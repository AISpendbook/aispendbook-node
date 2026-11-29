// Mark dist/cjs as CommonJS so Node loads it with require() despite "type": "module".
const fs = require("fs");
const path = require("path");

fs.writeFileSync(path.join(__dirname, "..", "dist", "cjs", "package.json"), JSON.stringify({ type: "commonjs" }) + "\n");
