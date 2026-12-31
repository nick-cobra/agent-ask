// From https://semver.org: a number has no zero in front, and what follows a "+" does not count.
const NUMBER = "(0|[1-9]\\d*)";
const EARLY = "(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)";
const BUILD = "[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*";
const VERSION = new RegExp(
  `^${NUMBER}\\.${NUMBER}\\.${NUMBER}(?:-(${EARLY}(?:\\.${EARLY})*))?(?:\\+${BUILD})?$`,
);

function parse(version) {
  const match = VERSION.exec(version);
  if (!match) return null;
  return { numbers: match.slice(1, 4).map(Number), early: match[4]?.split(".") ?? null };
}

// The order of early versions, from https://semver.org/#spec-item-11
function compareEarly(a, b) {
  if (!a || !b) return Number(!a) - Number(!b);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const [left, right] = [a[index], b[index]];
    if (left === right) continue;
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    const [leftIsNumber, rightIsNumber] = [left, right].map((part) => /^\d+$/.test(part));
    if (leftIsNumber && rightIsNumber) return Number(left) - Number(right);
    if (leftIsNumber !== rightIsNumber) return leftIsNumber ? -1 : 1;
    return left < right ? -1 : 1;
  }
  return 0;
}

/** True for the tested version and for later ones of the same minor version. */
export function isTestedVersion(version, tested) {
  const [found, known] = [parse(version), parse(tested)];
  if (!found || !known) return false;
  const [major, minor, patch] = found.numbers;
  if (major !== known.numbers[0] || minor !== known.numbers[1]) return false;
  return (patch - known.numbers[2] || compareEarly(found.early, known.early)) >= 0;
}
