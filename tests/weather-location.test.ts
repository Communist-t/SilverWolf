import test from "node:test";
import assert from "node:assert/strict";

import { extractWeatherLocations } from "../src/tools/weather-skill.js";

test("口语前缀“那武汉”会生成“武汉”候选", () => {
  const candidates = extractWeatherLocations(["那武汉 今日天气"]);
  assert.equal(candidates[0], "那武汉", "原词优先，避免误伤以“那”开头的地名");
  assert.ok(candidates.includes("武汉"), `候选应包含“武汉”，实际 ${candidates.join(",")}`);
});

test("“那么武汉”这类前缀会被清洗", () => {
  const candidates = extractWeatherLocations(["那么武汉今天天气咋样"]);
  assert.ok(candidates.includes("武汉"), `候选应包含“武汉”，实际 ${candidates.join(",")}`);
});

test("“那曲”这种真实地名保留原词", () => {
  const candidates = extractWeatherLocations(["那曲 天气"]);
  assert.equal(candidates[0], "那曲");
});

test("标准城市查询只生成一个候选，不额外发请求", () => {
  const candidates = extractWeatherLocations(["武汉 今天天气"]);
  assert.deepEqual(candidates, ["武汉"]);
});

test("没有地点时返回空数组", () => {
  assert.deepEqual(extractWeatherLocations(["今天天气怎么样"]), []);
});
