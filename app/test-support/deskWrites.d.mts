interface Found {
  over: string[];
  beside: string[];
}
export function writesIn(text: string, file: string, write: (verb: string) => boolean): Found;
export function deskWrites(page: { entry: string; root: string; door: string; write: (verb: string) => boolean }): {
  files: number;
  over: Record<string, string[]>;
  beside: Record<string, string[]>;
};
