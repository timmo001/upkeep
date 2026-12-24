import { expect, test } from "bun:test";
import { isNumber, readTrigger } from "./trigger.ts";

const atEnd = (text: string) => readTrigger(text, text.length);

test("a slash starting the box asks for commands", () => {
  expect(atEnd("/")).toEqual({ kind: "/", at: 0, query: "" });
  expect(atEnd("/comp")).toEqual({ kind: "/", at: 0, query: "comp" });
});

test("a slash anywhere else is only words", () => {
  expect(atEnd("see /comp")).toBeUndefined();
  expect(atEnd(" /comp")).toBeUndefined();
  expect(atEnd("one\n/comp")).toBeUndefined();
  expect(atEnd("/compact now")).toBeUndefined();
});

test("@ and # ask at the start of any word", () => {
  expect(atEnd("@test")).toEqual({ kind: "@", at: 0, query: "test" });
  expect(atEnd("see #12")).toEqual({ kind: "#", at: 4, query: "12" });
  expect(atEnd("one\n@")).toEqual({ kind: "@", at: 4, query: "" });
});

test("inside a word, or past it, nothing asks", () => {
  expect(atEnd("a@b")).toBeUndefined();
  expect(atEnd("owner/repo#12")).toBeUndefined();
  expect(atEnd("@test ")).toBeUndefined();
  expect(atEnd("#test\n")).toBeUndefined();
});

test("only # and digits is a whole number", () => {
  expect(isNumber(atEnd("see #12"))).toBe(true);
  expect(isNumber(atEnd("#"))).toBe(false);
  expect(isNumber(atEnd("#12a"))).toBe(false);
  expect(isNumber(atEnd("@12"))).toBe(false);
});

test("the query stops at the caret", () => {
  expect(readTrigger("hi @testing now", 8)).toEqual({
    kind: "@",
    at: 3,
    query: "test",
  });
  expect(readTrigger("/compact", 3)).toEqual({
    kind: "/",
    at: 0,
    query: "co",
  });
  expect(readTrigger("hi @testing", 3)).toBeUndefined();
  expect(readTrigger("/compact", 0)).toBeUndefined();
});
