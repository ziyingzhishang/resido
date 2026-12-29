export interface ParsedPlanItem {
  id: string;
  content: string;
  status: string;
}

export function parseInlineTextPlan(text: string): ParsedPlanItem[] | null;

declare const _default: {
  parseInlineTextPlan: typeof parseInlineTextPlan;
};
export default _default;
