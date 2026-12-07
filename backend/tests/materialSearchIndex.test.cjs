const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

// Capture every query the material model sends instead of reaching Postgres.
const queries = [];
const fakeClient = {
  query: async (sql, params = []) => {
    queries.push({ sql, params });
    return { rows: /COUNT\(\*\)/i.test(sql) ? [{ total: "0" }] : [] };
  },
};
require.cache[require.resolve("../helper/DBClientWrapper.js")] = {
  exports: async fn => fn(fakeClient),
};
const Material = require("../models/MaterialModel.js");

const MODEL = fs.readFileSync(path.join(__dirname, "../models/MaterialModel.js"), "utf8");
const MIGRATION = fs.readFileSync(
  path.join(__dirname, "../migration/20261207_material_search_trgm_index.sql"),
  "utf8"
);

const squash = sql => sql.replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")").trim();

// The planner only uses an expression index for the identical expression.
test("the trigram index is built on exactly the text the searches read", () => {
  const code = MODEL.match(/const MATERIAL_SEARCH_TEXT_SQL = `\((.*)\)`;/)[1];
  const index = MIGRATION.match(/USING gin \(\(([\s\S]*?)\) gin_trgm_ops\)/)[1];
  assert.equal(squash(index), squash(code.replace(/\bm\./g, "")));
});

// mat_sap_data_search_idx has no unit of measurement; adding it to the
// full-text expression is what made Postgres stop using that index.
test("the full-text expression leaves the unit of measurement out", () => {
  const tsvector = MODEL.match(/const MATERIAL_SEARCH_TSVECTOR_SQL = `(.*)`;/)[1];
  assert.doesNotMatch(tsvector, /unit_of_measurement/);
  for (const column of ["name", "description", "long_text", "alias1", "alias2", "alias3", "code"]) {
    assert.match(tsvector, new RegExp(`COALESCE\\(m\\.${column}, ''\\)`), column);
  }
});

// Every $n in a query has a parameter and every parameter is used.
const assertPlaceholdersMatch = ({ sql, params }) => {
  const used = [...sql.matchAll(/\$(\d+)/g)].map(m => Number(m[1]));
  const highest = used.length ? Math.max(...used) : 0;
  assert.equal(highest, params.length, `highest placeholder vs params in:\n${squash(sql)}`);
  for (let i = 1; i <= params.length; i++) {
    assert.ok(used.includes(i), `$${i} unused in:\n${squash(sql)}`);
  }
};

const searches = [
  ["searchAllMaterials", ["bearing 6205", 2, 25, []]],
  ["searchAllMaterials", ["ab", 1, 25, []]],
  ["searchAllMaterials", ["bear*6205", 1, 25, []]],
  ["searchMaterials", ["bearing 6205", 1, 25, [], null]],
  ["searchMaterials", ["bearing 6205", 1, 25, [], 7]],
  ["searchMaterials", ["x", 1, 25, [], 7]],
  ["searchMaterials", ["bear*6205", 1, 25, [], 7]],
];

for (const [fn, args] of searches) {
  test(`${fn}(${JSON.stringify(args[0])}${args[4] ? ", group" : ""}) numbers its parameters right`, async () => {
    queries.length = 0;
    await Material[fn](...args);
    const searchQueries = queries.filter(q => /FROM mat_sap_data m/.test(q.sql));
    assert.equal(searchQueries.length, 2, "count and page");
    searchQueries.forEach(assertPlaceholdersMatch);
  });
}

test("a plain search needs every word, one indexable ILIKE per word", async () => {
  queries.length = 0;
  await Material.searchAllMaterials("bearing 6205", 1, 25, []);
  const [count] = queries;
  assert.deepEqual(count.params, ["%bearing%", "%6205%", "bearing:* & 6205:*"]);
  assert.match(count.sql, /ILIKE \$1 AND .* ILIKE \$2\)/);
  assert.match(count.sql, /to_tsquery\('english', \$3\)/);
  assert.doesNotMatch(count.sql, /ILIKE (ALL|ANY)/);
});

test("a search of only short words skips full text and its ranking", async () => {
  queries.length = 0;
  await Material.searchAllMaterials("ab", 1, 25, []);
  const [count, page] = queries;
  assert.deepEqual(count.params, ["%ab%"]);
  assert.doesNotMatch(count.sql, /to_tsvector/);
  assert.match(page.sql, /\b0 AS rank/);
});

test("suggestions match any word and keep the whole term first", async () => {
  queries.length = 0;
  await Material.getSearchSuggestions({ query: "bearing skf", materialGroupCode: "905" });
  const [suggest] = queries;
  assertPlaceholdersMatch(suggest);
  assert.deepEqual(suggest.params, ["bearing skf", "%bearing%", "%skf%", "905", 10]);
  assert.match(suggest.sql, /ILIKE \$2 OR .* ILIKE \$3\)/);
});
