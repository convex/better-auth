import type { BetterAuthDBSchema, DBFieldAttribute } from "better-auth/db";

const resolveCdTarget = (
  relativeDir: string | null,
  cwdBasename: string
): string | null => {
  if (relativeDir === "") {
    return null;
  }
  if (relativeDir !== null) {
    return relativeDir;
  }
  return cwdBasename;
};

// Manually add fields to index on for schema generation,
// all fields in the schema specialFields are automatically indexed
export const indexFields = {
  account: [
    "accountId",
    ["accountId", "providerId"],
    // findCredentialAccount: Better Auth 1.7 looks the credential account up
    // by all three on every set, change and reset password.
    ["accountId", "providerId", "userId"],
    ["providerId", "userId"],
  ],
  // lastRequest: Better Auth prunes expired rows by it.
  rateLimit: ["key", "lastRequest"],
  session: ["expiresAt", ["expiresAt", "userId"]],
  verification: ["expiresAt", "identifier"],
  user: [["email", "name"], "name", "userId"],
  // OAuth Provider looks up consent by these fields on every authorization.
  oauthConsent: [
    ["clientId", "userId"],
    ["clientId", "referenceId", "userId"],
  ],
  // OAuth Provider deletes the tokens issued for an authorization code that
  // is used twice.
  oauthAccessToken: ["authorizationCodeId"],
  oauthRefreshToken: ["authorizationCodeId"],
};

// Return map of unique, sortable, and reference fields
const specialFields = (tables: BetterAuthDBSchema) =>
  Object.fromEntries(
    Object.entries(tables)
      .map(([key, table]) => {
        const fields = Object.fromEntries(
          Object.entries(table.fields)
            .map(([fieldKey, field]) => [
              field.fieldName ?? fieldKey,
              {
                ...(field.sortable ? { sortable: true } : {}),
                ...(field.unique ? { unique: true } : {}),
                ...(field.references ? { references: field.references } : {}),
              },
            ])
            .filter(([_key, value]) =>
              typeof value === "object" ? Object.keys(value).length > 0 : true
            )
        );
        return [key, fields];
      })
      .filter(([_key, value]) =>
        typeof value === "object" ? Object.keys(value).length > 0 : true
      )
  );

const mergedIndexFields = (
  tables: BetterAuthDBSchema
): Record<string, string[][]> =>
  Object.fromEntries(
    Object.entries(tables).map(([key, table]) => {
      const fieldName = (field: string) =>
        table.fields[field]?.fieldName ?? field;
      // Convex indexes are matched by sorted field prefix (see findIndex in
      // adapter-utils), so compound indexes are emitted in sorted field order.
      const sorted = (index: string[]) => [...index].sort();
      // Some indexed fields come from a plugin (`user.userId` from convex()),
      // so skip indexes on fields this table doesn't declare.
      const manualIndexes = (indexFields[key as keyof typeof indexFields] ?? [])
        .map((index) => (typeof index === "string" ? [index] : index))
        .filter((index) => index.every((field) => field in table.fields))
        .map((index) => sorted(index.map((field) => fieldName(field))));
      // Table-level indexes declared by Better Auth core or plugins (1.7
      // `indexes: [{ fields, unique }]`), in declared order.
      const schemaIndexes = (table.indexes ?? []).map((index) =>
        sorted(index.fields.map((field) => fieldName(field)))
      );
      // Single-field indexes for unique/sortable/reference fields, unless
      // an index above already starts with that field.
      const specialFieldIndexes = Object.keys(
        specialFields(tables)[key as keyof ReturnType<typeof specialFields>] ||
          {}
      )
        .filter(
          (field) =>
            !manualIndexes.concat(schemaIndexes).some((m) => m[0] === field)
        )
        .map((field) => [field]);
      const indexes: string[][] = [];
      for (const index of [
        ...manualIndexes,
        ...specialFieldIndexes,
        ...schemaIndexes,
      ]) {
        if (!indexes.some((i) => i.join("_") === index.join("_"))) {
          indexes.push(index);
        }
      }
      return [key, indexes];
    })
  );

export const createSchema = async ({
  file,
  tables,
}: {
  tables: BetterAuthDBSchema;
  file?: string;
}) => {
  // Hide these node builtins from Convex's esbuild so it doesn't try to
  // resolve them at bundle time. Only runs from the better-auth CLI.
  const path = await import(["p", "a", "t", "h"].join(""));
  const fs = await import(["f", "s"].join(""));
  const cwd = process.cwd();
  const baseName = path.basename(path.resolve(cwd, file ?? ""));
  // if the target directory is named "convex", they're almost definitely
  // generating the schema in the wrong directory, likely would replace the
  // app schema
  if (baseName === "convex") {
    throw new Error(
      "Better Auth schema must be generated in the Better Auth component directory."
    );
  }

  const findProjectRoot = (dir: string): string | null => {
    if (fs.existsSync(path.join(dir, "package.json"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return null;
    }
    return findProjectRoot(parent);
  };

  const projectRoot = findProjectRoot(cwd);
  const relativeDir =
    projectRoot !== null
      ? path.relative(projectRoot, cwd).split(path.sep).join("/")
      : null;
  const generateCommand = `npx auth generate${file ? ` --output ${file}` : ""}`;
  const cdTarget = resolveCdTarget(relativeDir, path.basename(cwd));
  const commandBlock = cdTarget
    ? ` *   cd ${cdTarget}\n *   ${generateCommand}`
    : ` *   ${generateCommand}`;

  let code: string = `/**
 * This file is auto-generated. Do not edit this file manually.
 * To regenerate the schema, from your project root:
 *
${commandBlock}
 *
 * To customize the schema, generate to an alternate file and import
 * the table definitions to your schema file. See
 * https://labs.convex.dev/better-auth/features/local-install#adding-custom-indexes.
 */

import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export const tables = {
`;

  for (const tableKey in tables) {
    const table = tables[tableKey]!;
    const modelName = table.modelName;

    // No id fields in Convex schema
    const fields = Object.fromEntries(
      Object.entries(table.fields).filter(([key]) => key !== "id")
    );

    function getType(name: string, field: DBFieldAttribute) {
      const type = field.type as
        | "string"
        | "number"
        | "boolean"
        | "date"
        | "json"
        | `${"string" | "number"}[]`;

      const typeMap: Record<typeof type, string> = {
        string: `v.string()`,
        boolean: `v.boolean()`,
        number: `v.number()`,
        date: `v.number()`,
        json: `v.string()`,
        "number[]": `v.array(v.number())`,
        "string[]": `v.array(v.string())`,
      } as const;
      return typeMap[type];
    }

    const indexes =
      mergedIndexFields(tables)[tableKey]?.map((indexArray) => {
        const indexName = indexArray.join("_");
        return `.index("${indexName}", ${JSON.stringify(indexArray)})`;
      }) || [];

    const schema = `${modelName}: defineTable({
${Object.keys(fields)
  .map((field) => {
    const attr = fields[field]!;
    const type = getType(field, attr as DBFieldAttribute);
    const optional = (fieldSchema: string) =>
      attr.required
        ? fieldSchema
        : `v.optional(v.union(v.null(), ${fieldSchema}))`;
    return `    ${attr.fieldName ?? field}: ${optional(type)},`;
  })
  .join("\n")}
  })${indexes.length > 0 ? `\n    ${indexes.join("\n    ")}` : ""},\n`;
    code += `  ${schema}`;
  }

  code += `};

const schema = defineSchema(tables);

export default schema;
`;

  return {
    code,
    path: file ?? "./schema.ts",
    overwrite: true,
  };
};
