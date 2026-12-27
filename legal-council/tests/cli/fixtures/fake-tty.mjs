process.stdout.isTTY = true;
process.stdin.isTTY = true;
process.stdin.setRawMode = function setRawMode() {
  return this;
};
