const { Pool, types } = require("pg");

// Postgres BIGINT (type id 20) arrives as a string by default. Our counters and nano-dollar
// amounts stay far below 2^53, so plain JS numbers are exact.
types.setTypeParser(20, (value) => Number(value));

function createPool(connectionString) {
  return new Pool({ connectionString });
}

module.exports = { createPool };
