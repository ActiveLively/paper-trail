// How author profiles are worked out from a list of papers. No network: the papers here
// are made up, shaped like the ones lib/authors.js reads from OpenAlex.

import test from "node:test";
import assert from "node:assert/strict";

import { nameMatch, placesFrom, sortOutNamesakes, clustersOf } from "../lib/authors.js";

const place = (name, lineage = []) => ({ id: name, name, type: "education", lineage: [name, ...lineage] });
let n = 0;
/** One made-up paper: year, the places printed for our author, and the co-authors. */
const paper = (year, places, coauthors, extra = {}) => ({
  key: `paper ${++n}`, year, cites: 10, stated: "", topic: "",
  places: places.map((p) => (typeof p === "string" ? place(p) : p)),
  coauthors, size: coauthors.length + 1, ...extra,
});
const many = (count, make) => Array.from({ length: count }, (_, i) => make(i));

test("names: same person under initials and middle names, different people otherwise", () => {
  assert.equal(nameMatch("Geoffrey Hinton", "Geoffrey Hinton"), 3);
  assert.equal(nameMatch("Jimmy Ba", "Jimmy Lei Ba"), 2);
  assert.equal(nameMatch("G. E. Hinton", "Geoffrey Hinton"), 1);
  assert.equal(nameMatch("Alex Graves", "Alexander Graves"), 1);
  assert.equal(nameMatch("Jian Sun", "Jing Sun"), 0);
  assert.equal(nameMatch("Jian Sun", "Jian Wang"), 0);
});

test("places: a place named on one paper among many is left out", () => {
  const works = [
    ...many(6, (i) => paper(2018 + (i % 3), ["Google"], ["a"])),
    paper(2019, ["Duke"], ["a"]),
  ];
  const { current, also, previous, maybe } = placesFrom(works);
  assert.equal(current.name, "Google");
  assert.deepEqual([...also, ...previous].map((p) => p.name), []);
  assert.equal(maybe, null);
});

test("places: a place that never led is not listed as somewhere they were before", () => {
  // Two papers say Duke, in years when eight say Google.
  const works = [
    ...many(8, (i) => paper(2018 + (i % 4), ["Google"], ["a"])),
    paper(2019, ["Duke"], ["a"]), paper(2020, ["Duke"], ["a"]),
    ...many(3, () => paper(2024, ["Google"], ["a"])),
  ];
  const { current, previous } = placesFrom(works);
  assert.equal(current.name, "Google");
  assert.deepEqual(previous, []);
});

test("places: a move shows the new place now and the old one before", () => {
  const works = [
    ...many(6, (i) => paper(2015 + i, ["Meta"], ["a"])),
    ...many(4, (i) => paper(2024 + (i % 2), ["MIT"], ["b"])),
  ];
  const { current, previous } = placesFrom(works);
  assert.equal(current.name, "MIT");
  assert.equal(current.years, "2024–2025");
  assert.equal(current.asOf, 2025);
  assert.deepEqual(previous.map((p) => `${p.name} ${p.years}`), ["Meta 2015–2020"]);
});

test("places: a second place on recent papers is shown alongside, not as the past", () => {
  const works = [
    ...many(10, (i) => paper(2022 + (i % 4), ["Berkeley"], ["a"])),
    ...many(3, (i) => paper(2024 + (i % 2), ["Amazon"], ["a"])),
  ];
  const { current, also, previous } = placesFrom(works);
  assert.equal(current.name, "Berkeley");
  assert.deepEqual(also.map((p) => p.name), ["Amazon"]);
  assert.deepEqual(previous, []);
});

test("places: a single newer paper elsewhere is offered as a guess only", () => {
  const works = [
    ...many(6, (i) => paper(2016 + i, ["Google"], ["a"])),
    paper(2026, ["Nvidia"], ["z"]),
  ];
  const { current, maybe } = placesFrom(works);
  assert.equal(current.name, "Google");
  assert.equal(current.asOf, 2021);
  assert.deepEqual(maybe, { name: "Nvidia", type: "education", years: "2026" });
});

test("places: a lab and its parent count as one place", () => {
  const works = [
    ...many(4, (i) => paper(2020 + i, ["Microsoft"], ["a"])),
    ...many(3, (i) => paper(2020 + i, [place("Microsoft Research Asia", ["Microsoft"])], ["a"])),
  ];
  const { current, also, previous } = placesFrom(works);
  assert.equal(current.name, "Microsoft");
  assert.deepEqual([...also, ...previous], []);
});

test("places: a paper that gives the author everyone's affiliations is ignored", () => {
  const works = [
    ...many(4, (i) => paper(2020 + i, ["Google"], ["a"])),
    paper(2021, ["Sussex", "Technion", "Cambridge", "NYU"], ["a"]),
    paper(2022, ["Sussex", "Technion", "Cambridge", "NYU"], ["a"]),
  ];
  const { current, also, previous } = placesFrom(works);
  assert.equal(current.name, "Google");
  assert.deepEqual([...also, ...previous], []);
});

test("clusters: papers join through shared co-authors, but not through a huge author list", () => {
  const a = paper(2020, [], ["x", "y"]);
  const b = paper(2021, [], ["y", "z"]);
  const c = paper(2021, [], ["z"]);
  const d = paper(2021, [], ["q"]);
  const crowd = paper(2021, [], ["x", "q"], { size: 500 });
  const groups = clustersOf([a, b, c, d, crowd]).map((g) => g.length).sort();
  assert.deepEqual(groups, [1, 1, 3]);
});

test("namesakes: someone publishing elsewhere through the same years is a different person", () => {
  const seed = paper(2015, ["Microsoft"], ["he", "zhang"]);
  const mine = [seed, ...many(5, (i) => paper(2012 + i, ["Microsoft"], ["he"])), ...many(5, (i) => paper(2017 + i, ["Megvii"], ["zhang"]))];
  const theirs = many(4, (i) => paper(2014 + i, ["Macau"], ["someone"]));
  const { works, mixed, total } = sortOutNamesakes(seed, [...theirs, ...mine]);
  assert.equal(mixed, true);
  assert.equal(total, 15);
  assert.equal(works.length, 11);
  assert.ok(works.every((w) => !w.places.some((p) => p.name === "Macau")));
});

test("namesakes: a move to a new place with new co-authors is the same person", () => {
  const seed = paper(2015, ["Microsoft"], ["zhang"]);
  const before = [seed, ...many(6, (i) => paper(2016 + i, ["Meta"], ["zhang"]))];
  const after = many(5, (i) => paper(2024 + (i % 2), ["MIT"], ["student"]));
  const { works, mixed } = sortOutNamesakes(seed, [...after, ...before]);
  assert.equal(mixed, false);
  assert.equal(works.length, 12);
});

test("namesakes: a short stint elsewhere in the middle of a career is the same person", () => {
  const seed = paper(2020, ["Berkeley"], ["abbeel"]);
  const main = [seed, ...many(6, (i) => paper(2013 + i, ["Berkeley"], ["abbeel"]))];
  const stint = [paper(2016, ["Stanford"], ["ermon"]), paper(2016, ["Stanford"], ["ermon"])];
  assert.equal(sortOutNamesakes(seed, [...main, ...stint]).mixed, false);
});

test("namesakes: papers at the same place in the same years belong to the same person", () => {
  // The paper being read has one co-author who appears nowhere else.
  const seed = paper(2014, ["Amsterdam"], ["ba"]);
  const rest = [...many(4, (i) => paper(2013 + i, ["Amsterdam"], ["welling"])), ...many(5, (i) => paper(2018 + i, ["Google"], ["welling"]))];
  const { works, mixed } = sortOutNamesakes(seed, [seed, ...rest]);
  assert.equal(mixed, false);
  assert.equal(works.length, 10);
});

test("namesakes: one stray paper at the other person's place does not join the two", () => {
  const seed = paper(2020, ["Stanford"], ["ermon"]);
  const mine = [seed, ...many(7, (i) => paper(2019 + (i % 4), ["Stanford"], ["ermon"]))];
  // A radiologist with the same name; one of their papers was filed under Stanford by mistake.
  const theirs = [...many(12, (i) => paper(2017 + (i % 8), ["ECNU"], ["radiologist"])), paper(2020, ["Stanford"], ["radiologist"])];
  const { works, mixed } = sortOutNamesakes(seed, [...theirs, ...mine]);
  assert.equal(mixed, true);
  assert.equal(works.length, 8);
});
