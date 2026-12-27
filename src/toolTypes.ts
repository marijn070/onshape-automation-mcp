export interface TextBlock {
  type: 'text';
  text: string;
}
export interface ImageBlock {
  type: 'image';
  data: string;
  mimeType: 'image/png';
}
export type ContentBlock = TextBlock | ImageBlock;

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, any>;
  handler: (args: any) => Promise<{ content: ContentBlock[]; isError?: boolean } | string>;
}
