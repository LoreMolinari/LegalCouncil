export default function globalTeardown() {
  delete process.env.LC_LIVE_GATE_DIR;
  delete process.env.LC_LIVE_GATE_POINTER;
}
