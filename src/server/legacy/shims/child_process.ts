// Video transcoding (ffmpeg) cannot run on the edge runtime; the original file is always served.
export function spawn() {
  const proc: any = {
    on(ev: string, cb: any) {
      if (ev === "error") setTimeout(() => cb(new Error("ffmpeg unavailable")), 0);
      return proc;
    },
    kill() {},
  };
  return proc;
}
