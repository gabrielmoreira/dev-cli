import { expect, it } from "bun:test";
import { readOriginUrl } from "../../src/git.ts";

const origin = (body: string) => `[core]\n\tbare = true\n[remote "origin"]\n${body}`;

// undefined: the file uses syntax only git should interpret, so the caller asks git.
it.each([
  [
    "a plain url",
    origin("\turl = https://x/a\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n"),
    "https://x/a",
  ],
  ["CRLF lines", origin("\turl = https://x/a\r\n"), "https://x/a"],
  ["the last of several values", origin("\turl = a\n\tURL = b\n"), "b"],
  ["no origin", '[remote "upstream"]\n\turl = https://x/up\n', null],
  ["an include", `[include]\n\tpath = more\n${origin("\turl = a\n")}`, undefined],
  ["a quoted value", origin('\turl = "a b"\n'), undefined],
  ["a trailing comment", origin("\turl = a # note\n"), undefined],
  ["the old section syntax", "[remote.origin]\n\turl = a\n", undefined],
] as const)("reads %s", (_case, text, expected) => {
  expect(readOriginUrl(text)).toBe(expected);
});
