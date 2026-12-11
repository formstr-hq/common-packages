// What a tab looks like besides its cells, in the shape the app's grid keeps it (src/lib/v2/bigSheet.ts there).
// The layout merge reads and writes these fields of a WorkbookSheet.

import type { Tombstones } from "../format/idRefs";
import type { TabSeq, WorkbookConditionalRule } from "../format/workbook";
import type { Stamp } from "./hlc";

export interface TabLayout {
  columnWidths?: Record<number, number>;
  rowHeights?: Record<number, number>;
  hiddenRows?: number[];
  hiddenColumns?: number[];
  frozen?: { rows: number; columns: number };
  zoom?: number;
  conditionalFormats?: WorkbookConditionalRule[];
  filter?: { col: number; header: boolean; hidden: number[]; summary: string };
  merges?: { r: number; c: number; rs: number; cs: number }[];
  tombs?: { rows: Tombstones; cols: Tombstones };
  images?: { id: string; src: string; row: number; col: number; dx: number; dy: number; width: number; height: number }[];
  borders?: { r1: number; c1: number; r2: number; c2: number; type: "all" | "outside" | "inside" | "top" | "bottom" | "left" | "right" | "none"; color?: string; style?: string }[];
  seq?: TabSeq;
  lt?: Record<string, Stamp>;
}
