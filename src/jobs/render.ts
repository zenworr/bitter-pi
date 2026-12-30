function bytes(n: number) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let i = 0;
  while (n >= 1024) { n /= 1024; i++; }
  return Number(n.toFixed(1)) + " " + units[i];
}

// Pi keeps reading for a moment after Bash exits. The recorded state stays "draining".
const stateLabel = (state: string) => state === "draining" ? "finishing" : state;

export { bytes, stateLabel };
