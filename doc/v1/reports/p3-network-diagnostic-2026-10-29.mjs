// Temporary diagnostic import: no headers, bodies, tokens or full errors.
import { ClientRequest } from "node:http";
import { channel } from "node:diagnostics_channel";
const emit = ClientRequest.prototype.emit;
ClientRequest.prototype.emit = function(event, ...args) {
  if (event === "error" && (this.path === "/v1/rpc" || args[0]?.code !== "ECONNRESET")) {
    console.error("[DEBUG-t16net]", JSON.stringify({ pid: process.pid, time: new Date().toISOString(), code: args[0]?.code,
      syscall: args[0]?.syscall, path: this.path, host: this.getHeader("host"), reusedSocket: this.reusedSocket }));
  }
  return emit.call(this, event, ...args);
};
channel("undici:request:error").subscribe(({ request, error }) => {
  console.error("[DEBUG-t16fetch]", JSON.stringify({ pid: process.pid, time: new Date().toISOString(), origin: String(request?.origin),
    path: request?.path, code: error?.code, causeCode: error?.cause?.code }));
});
