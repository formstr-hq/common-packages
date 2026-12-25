import { describe, expect, it } from "vitest";

import { mergeCardVersions, stampChanges, type CardVersion } from "./cardMerge";

const base = (title = "old", column = "todo"): string[][] => [
  ["d", "c"],
  ["a", "board"],
  ["title", title],
  ["rank", "10"],
  ["s", column],
];
const version = (id: string, pubkey: string, at: number, inner: string[][]): CardVersion => ({
  id,
  pubkey,
  created_at: at,
  inner,
});
const value = (inner: string[][], name: string) => inner.find((t) => t[0] === name)?.[1];
const edit = (
  from: CardVersion[],
  id: string,
  by: string,
  at: number,
  set: Record<string, string>,
) => {
  const merged = mergeCardVersions(from)!.inner;
  const next = merged.map((t) => (t[0] in set ? [t[0], set[t[0]]] : t));
  return version(id, by, at, stampChanges(merged, next, at, by));
};

describe("mergeCardVersions", () => {
  const first = version("1", "alice", 100, base());

  it("keeps two people's changes to different fields", () => {
    const moved = edit([first], "2", "alice", 110, { s: "doing" });
    const renamed = edit([first], "3", "bob", 112, { title: "new" });
    for (const order of [
      [moved, renamed],
      [renamed, moved],
    ]) {
      const { inner, changedBy } = mergeCardVersions(order)!;
      expect(value(inner, "s")).toBe("doing");
      expect(value(inner, "title")).toBe("new");
      expect(changedBy).toMatchObject({ place: "alice", title: "bob" });
    }
  });

  it("takes the later change when both changed the same field", () => {
    const a = edit([first], "2", "alice", 110, { s: "doing" });
    const b = edit([first], "3", "bob", 112, { s: "done" });
    expect(value(mergeCardVersions([a, b])!.inner, "s")).toBe("done");
  });

  it("agrees whatever the order when both change a field in the same second", () => {
    const a = edit([first], "2", "alice", 110, { s: "doing" });
    const b = edit([first], "3", "bob", 110, { s: "done" });
    expect(value(mergeCardVersions([a, b])!.inner, "s")).toBe(
      value(mergeCardVersions([b, a])!.inner, "s"),
    );
  });

  it("treats a client that doesn't stamp as having changed the whole card", () => {
    const moved = edit([first], "2", "alice", 110, { s: "doing" });
    // It copies the stamps it doesn't know, but none is from its own time.
    const plain = version(
      "3",
      "bob",
      120,
      moved.inner.map((t) => (t[0] === "title" ? ["title", "plain"] : t)),
    );
    const merged = mergeCardVersions([moved, plain])!;
    expect(value(merged.inner, "title")).toBe("plain");
  });

  it("doesn't let a stamp claim to be later than its event", () => {
    const cheat = version("2", "bob", 110, [
      ...base("cheat"),
      ["changed", "title", "999999", "bob"],
      ["changed", "", "110", "bob"],
    ]);
    const later = edit([first], "3", "alice", 120, { title: "honest" });
    expect(value(mergeCardVersions([cheat, later])!.inner, "title")).toBe("honest");
  });

  it("names the signer when a change is credited to someone who didn't sign it", () => {
    const forged = version("2", "bob", 110, [
      ...base("alice never wrote this"),
      ["changed", "title", "110", "alice"],
      ["changed", "", "110", "bob"],
    ]);
    expect(mergeCardVersions([first, forged])!.changedBy.title).toBe("bob");
  });

  it("removes a field somebody cleared", () => {
    const tagged = version("1", "alice", 100, [...base(), ["x-agent", "claude"]]);
    const merged = mergeCardVersions([tagged])!.inner;
    const cleared = version(
      "2",
      "bob",
      110,
      stampChanges(
        merged,
        merged.filter((t) => t[0] !== "x-agent"),
        110,
        "bob",
      ),
    );
    expect(value(mergeCardVersions([tagged, cleared])!.inner, "x-agent")).toBeUndefined();
  });
});
