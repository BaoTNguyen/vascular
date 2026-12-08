import asyncio, json, os, sys, time

ALLOW = {tuple(h.rsplit(":", 1)) for h in os.environ["ALLOW"].split(",")}

def log(**kw):
    print(json.dumps({"ts": time.time(), **kw}), flush=True)

async def pipe(r, w):
    try:
        while data := await r.read(65536):
            w.write(data)
            await w.drain()
    finally:
        w.close()

async def handle(r, w):
    line = (await r.readline()).decode(errors="replace").strip()
    while (await r.readline()) not in (b"\r\n", b"\n", b""):
        pass
    parts = line.split()
    if len(parts) != 3 or parts[0] != "CONNECT" or ":" not in parts[1]:
        log(decision="deny", reason="not-connect", request=line[:200])
        w.write(b"HTTP/1.1 403 Forbidden\r\n\r\n"); await w.drain(); w.close(); return
    host, port = parts[1].rsplit(":", 1)
    if (host.lower(), port) not in ALLOW:
        log(decision="deny", host=host, port=port)
        w.write(b"HTTP/1.1 403 Forbidden\r\n\r\n"); await w.drain(); w.close(); return
    try:
        ur, uw = await asyncio.open_connection(host, int(port))
    except OSError as e:
        log(decision="error", host=host, port=port, error=str(e))
        w.write(b"HTTP/1.1 502 Bad Gateway\r\n\r\n"); await w.drain(); w.close(); return
    log(decision="allow", host=host, port=port)
    w.write(b"HTTP/1.1 200 Connection Established\r\n\r\n"); await w.drain()
    await asyncio.gather(pipe(r, uw), pipe(ur, w), return_exceptions=True)

async def main():
    server = await asyncio.start_server(handle, "0.0.0.0", 3128)
    log(decision="listening", allow=sorted(f"{h}:{p}" for h, p in ALLOW))
    async with server:
        await server.serve_forever()

asyncio.run(main())
