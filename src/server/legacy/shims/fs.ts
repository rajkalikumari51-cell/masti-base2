// Disk is not available on the edge runtime; data lives in Lovable Cloud instead.
const noop = () => {};
const fs = {
  existsSync: () => false,
  mkdirSync: noop,
  writeFileSync: noop,
  copyFileSync: noop,
  renameSync: noop,
  unlinkSync: noop,
  readFileSync: () => { throw new Error("fs unavailable"); },
  statSync: () => { throw new Error("fs unavailable"); },
  createReadStream: () => { throw new Error("fs unavailable"); },
  readdirSync: () => [],
};
export default fs;
