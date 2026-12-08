import { createConnection } from "node:net";
import { parseHeartdRpc, type HeartdRpc } from "@vascular/contracts";

export class HeartdClient {
	readonly #socketPath: string;

	constructor(socketPath: string) {
		this.#socketPath = socketPath;
	}

	async call(req: HeartdRpc): Promise<HeartdRpc> {
		const rawReq = JSON.stringify(parseHeartdRpc(JSON.stringify(req)));
		const rawReply = await new Promise<string>((resolve, reject) => {
			const sock = createConnection(this.#socketPath);
			let buf = "";
			sock.on("error", reject);
			sock.on("connect", () => {
				sock.write(`${rawReq}\n`);
			});
			sock.on("data", (chunk) => {
				buf += chunk.toString("utf8");
				const nl = buf.indexOf("\n");
				if (nl !== -1) {
					const line = buf.slice(0, nl);
					sock.end();
					resolve(line);
				}
			});
			sock.on("end", () => {
				if (buf.trim()) resolve(buf.trim());
				else reject(new Error("heartd closed socket without reply"));
			});
		});
		return parseHeartdRpc(rawReply);
	}
}
