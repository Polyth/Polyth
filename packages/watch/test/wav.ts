// Builds a WAV file with chosen defects for the parser and route tests.
export const wav = (opts: { rate?: number; channels?: number; bits?: number; format?: number; samples?: number; extra?: boolean; claim?: number } = {}) => {
  const samples = opts.samples ?? 160;
  const data = Buffer.alloc(samples * 2, 1);
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(opts.format ?? 1, 0); fmt.writeUInt16LE(opts.channels ?? 1, 2);
  fmt.writeUInt32LE(opts.rate ?? 16000, 4); fmt.writeUInt32LE((opts.rate ?? 16000) * 2, 8);
  fmt.writeUInt16LE(2, 12); fmt.writeUInt16LE(opts.bits ?? 16, 14);
  const chunk = (id: string, body: Buffer, claim = body.length) => {
    const head = Buffer.alloc(8); head.write(id, 0, "ascii"); head.writeUInt32LE(claim, 4);
    return Buffer.concat([head, body, body.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
  };
  const parts = [chunk("fmt ", fmt), ...(opts.extra ? [chunk("LIST", Buffer.from("abc"))] : []), chunk("data", data, opts.claim)];
  const body = Buffer.concat([Buffer.from("WAVE"), ...parts]);
  const head = Buffer.alloc(8); head.write("RIFF", 0, "ascii"); head.writeUInt32LE(body.length, 4);
  return new Uint8Array(Buffer.concat([head, body]));
};
