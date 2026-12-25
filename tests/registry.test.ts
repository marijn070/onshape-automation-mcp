import { expect, test } from 'bun:test';
import { selectTools, withoutExtraImages } from '../src/registry';
import type { ContentBlock, ToolSpec } from '../src/toolTypes';

const tool = (name: string): ToolSpec => ({ name, description: '', inputSchema: { type: 'object', properties: {} }, handler: async () => '' });
const tools = [tool('a'), tool('b')];
const content: ContentBlock[] = [{ type: 'image', data: '', mimeType: 'image/png' }, { type: 'text', text: 'ok' }];

test('all tools are exposed unless a selection is given', () => {
  expect(selectTools(tools, undefined)).toEqual(tools);
  expect(selectTools(tools, ' b ,').map((t) => t.name)).toEqual(['b']);
});
test('a misspelled tool name fails loudly', () => {
  expect(() => selectTools(tools, 'a,nope')).toThrow('nope');
});
test('on-request mode keeps only screenshots that were asked for', () => {
  expect(withoutExtraImages('create_extrude', content, 'on-request')).toEqual([{ type: 'text', text: 'ok' }]);
  expect(withoutExtraImages('take_screenshot', content, 'on-request')).toEqual(content);
  expect(withoutExtraImages('create_extrude', content, undefined)).toEqual(content);
});
