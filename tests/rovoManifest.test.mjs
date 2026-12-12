/**
 * The Rovo parts of manifest.yml and the delay triage skill: do all the names
 * that refer to each other match, and are Forge's limits respected?
 *
 * Forge checks much of this in `forge lint`, but that needs a login. These
 * checks also cover what lint cannot know: that the MCP server shares no
 * action that writes, that the agent's prompt describes every action, and that
 * the skill's task list still matches the turnaround template.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { NARROWBODY_TEMPLATE } from '../src/turnaround/template.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const manifest = parse(read('manifest.yml'));
const { modules } = manifest;
const actions = new Map(modules.action.map((action) => [action.key, action]));
const [agent] = modules['rovo:agent'];
const [skill] = modules['rovo:skill'];
const [mcp] = modules['rovo:mcp'];

const skillFile = read(`${skill.source.dir}/SKILL.md`);
const [, frontmatterText, skillBody] = skillFile.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
const frontmatter = parse(frontmatterText);

test('every action named by the agent, the skill and the MCP server exists', () => {
  for (const key of [...agent.actions, ...skill.dependencies.tools, ...mcp.tools]) assert.ok(actions.has(key), key);
  for (const key of agent.skills) assert.ok(modules['rovo:skill'].some((candidate) => candidate.key === key), key);
});

test('the MCP server shares only read actions, never create-escalation', () => {
  for (const key of mcp.tools) assert.equal(actions.get(key).actionVerb, 'GET', key);
  assert.ok(!mcp.tools.includes('create-escalation'));
  // This one only reads, but it returns colleagues' names and workload.
  assert.ok(!mcp.tools.includes('who-can-help'));
});

test("the agent's prompt describes every action it has, and counts them correctly", () => {
  for (const key of agent.actions) assert.ok(agent.prompt.includes(`"${actions.get(key).name}"`), key);
  const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
  assert.ok(agent.prompt.includes(`You have ${words[agent.actions.length]} actions`));
});

test('app.rovo is present and within Forge limits', () => {
  const { tag, description, keywords } = manifest.app.rovo;
  assert.ok(tag.length > 0 && tag.length <= 8);
  assert.ok(description.length > 0 && description.length <= 100);
  assert.ok(keywords.length > 0 && keywords.join('').length <= 50);
});

test('names are within the Forge limit of 30 characters', () => {
  assert.ok(mcp.name.length <= 30);
  assert.ok(agent.name.length <= 30);
});

test('SKILL.md: the name matches its folder, and the limits are respected', () => {
  assert.equal(frontmatter.name, skill.source.dir.split('/').at(-1));
  assert.match(frontmatter.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.ok(frontmatter.description.length >= 50 && frontmatter.description.length <= 1024);
  assert.ok(skillBody.split('\n').length <= 500);
});

test('SKILL.md allows and explains every action the skill depends on', () => {
  const allowed = frontmatter['allowed-tools'].split(' ');
  assert.deepEqual([...allowed].sort(), [...skill.dependencies.tools].sort());
  for (const key of allowed) assert.ok(skillBody.includes(`\`${key}\``), key);
});

test("SKILL.md's task table matches the turnaround template", () => {
  const rows = [...skillBody.matchAll(/^\| ([A-Z]{3}) \| (.+?) \| (.+?) \|$/gm)].map(([, code, name, team]) => ({ code, name, team }));
  assert.deepEqual(rows, NARROWBODY_TEMPLATE.tasks.map(({ code, name, team }) => ({ code, name, team })));
});
