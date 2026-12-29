module.exports = {
  structuredPatch: require("diff").structuredPatch,
  yaml: require("js-yaml"),
  match: require("picomatch"),
  jsonc: require("jsonc-parser"),
  ...require("@modelcontextprotocol/sdk/client/index.js"),
  ...require("@modelcontextprotocol/sdk/client/stdio.js"),
  ...require("@modelcontextprotocol/sdk/client/streamableHttp.js"),
  ...require("@modelcontextprotocol/sdk/client/sse.js"),
};
