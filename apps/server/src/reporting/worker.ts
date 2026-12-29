import { evaluate, options } from "./report.js";

// This entry point only runs in a fork. No server, database or CLI file output.
const config = options(JSON.parse(process.argv[2]!));
if (!config || !process.send) throw Error("Expected a benchmark child process");
process.once("disconnect", () => process.exit(1));
const report = evaluate(config, (done) => process.send!({ done }));
process.send({ report }, (error) => process.exit(error ? 1 : 0));
