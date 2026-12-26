import type { VisualizeInlineContent, VisualizePaneSource } from '../shared/visualize';
import { inlinePageDocument } from '../shared/visualize-inline-page';

let bundledEcharts: string | undefined;

export function isBundledEcharts(source: string): boolean {
  return source === bundledEcharts;
}

/** The ECharts browser build, as a string (a lazy chunk of the renderer). */
export async function loadEchartsSource(): Promise<string> {
  if (bundledEcharts === undefined) {
    bundledEcharts = (await import('echarts/dist/echarts.min.js?raw')).default;
  }
  return bundledEcharts;
}

export async function remoteInlinePageSource(
  content: VisualizeInlineContent,
  echartsSource: () => Promise<string> = loadEchartsSource
): Promise<VisualizePaneSource> {
  const echarts = content.kind === 'chart' ? { inline: await echartsSource() } : undefined;
  return { kind: 'html', srcdoc: inlinePageDocument(content, echarts) };
}
