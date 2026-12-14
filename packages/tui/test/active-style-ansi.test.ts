import assert from "node:assert";
import { describe, it } from "node:test";
import { getActiveStyleAnsi } from "../src/utils.ts";

describe("getActiveStyleAnsi", () => {
	it("returns the colors and attributes active at the end", () => {
		assert.strictEqual(getActiveStyleAnsi("\x1b[1mbold \x1b[31mred"), "\x1b[1;31m");
	});

	it("returns nothing after a reset", () => {
		assert.strictEqual(getActiveStyleAnsi("\x1b[31mred\x1b[0m plain"), "");
	});

	it("leaves out an open hyperlink", () => {
		assert.strictEqual(getActiveStyleAnsi("\x1b]8;;https://example.com\x07\x1b[34mlink"), "\x1b[34m");
	});
});
