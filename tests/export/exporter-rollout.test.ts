import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildPptxBlob, buildResourcePackZip } from '@/lib/export/use-export-pptx';
import { buildClassroomExportZip } from '@/lib/export/use-export-classroom';
import { buildStandaloneHtmlExport } from '@/lib/export/standalone-html/build-standalone-html';
import { STANDALONE_PLAYER_STRING_KEYS } from '@/lib/export/standalone-html/contract';
import type { StandalonePlayerStrings } from '@/lib/export/standalone-html/contract';
import { StandaloneHtmlTooLargeError } from '@/lib/export/standalone-html/limits';
import { isExporterSdkEnabled } from '@/lib/config/feature-flags';
import { standaloneFixtureStage } from '../fixtures/standalone-html-classroom';
import type { Scene } from '@/lib/types/stage';

vi.mock('@openmaic/exporter/pptx', { spy: true });
vi.mock('@openmaic/exporter/html', { spy: true });
vi.mock('@openmaic/exporter/zip', { spy: true });
vi.mock('@/lib/document-store', () => ({ accessDocument: async () => ({}) }));
vi.mock('@/lib/media/asset-manifest', () => ({
  buildStageAssetManifest: async () => ({ entries: [] }),
}));
vi.mock('@/lib/pbl/v2/runtime/document-persistence', () => ({
  preparePBLScenesForDocumentPersistence: async (_id: string, scenes: Scene[]) => scenes,
}));
vi.mock('@/lib/pbl/v3/package-client', () => ({ attachClassroomProjects: async () => {} }));

import { exportPptx } from '@openmaic/exporter/pptx';
import {
  buildStandaloneZip,
  exportStandaloneHtml,
  inlineHtmlAssets,
} from '@openmaic/exporter/html';
import { createClassroomManifest, exportClassroomZip } from '@openmaic/exporter/zip';

const stage = standaloneFixtureStage('exporter-rollout');
const scenes: Scene[] = [
  {
    id: 'widget',
    stageId: stage.id,
    title: 'Widget',
    type: 'interactive',
    order: 0,
    content: { type: 'interactive', html: '<p>Widget</p>', url: '' },
  },
];
const strings = Object.fromEntries(
  STANDALONE_PLAYER_STRING_KEYS.map((key) => [key, key]),
) as StandalonePlayerStrings;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe('exporter SDK rollout', () => {
  it.each([
    [undefined, true],
    ['true', true],
    ['1', true],
    ['false', false],
    ['0', false],
  ] as const)('reads deployment value %s at runtime', (value, expected) => {
    vi.stubEnv('OPENMAIC_ENABLE_EXPORTER_SDK', value);
    expect(isExporterSdkEnabled()).toBe(expected);
  });

  it.each([
    // The fork's deck builder stays on the inlined path by default: it stamps
    // the AIGC notice and writes the standalone link as readable text, which
    // the SDK path does not do yet. The other formats follow upstream and
    // route to the SDK unless explicitly disabled.
    [undefined, false, true],
    [false, false, false],
    [true, true, true],
  ] as const)(
    'routes all classroom formats with useExporterSdk=%s',
    async (useExporterSdk, expectPptxSdk, expectSdk) => {
      const pptx = await buildPptxBlob(
        [],
        [],
        9 / 16,
        960,
        96,
        96 / 72,
        undefined,
        undefined,
        useExporterSdk,
      );
      const classroom = await buildClassroomExportZip(stage, scenes, {}, useExporterSdk);
      const resourcePack = await buildResourcePackZip(scenes, {
        viewportRatio: 9 / 16,
        viewportSize: 960,
        ratioPx2Inch: 96,
        ratioPx2Pt: 96 / 72,
        fileName: 'course',
        getPptxBlob: async () => pptx,
        useExporterSdk,
      });
      const options = { strings, lang: 'en', fetchAsset: async () => '', useExporterSdk };
      const html = await buildStandaloneHtmlExport(stage, scenes, options);
      const offline = await buildStandaloneHtmlExport(stage, scenes, { ...options, format: 'zip' });

      expect(pptx.size).toBeGreaterThan(0);
      const archive = await JSZip.loadAsync(await classroom.zip.arrayBuffer());
      const manifest = JSON.parse(await archive.file('manifest.json')!.async('string'));
      expect(manifest.scenes).toMatchObject([
        { title: 'Widget', content: { html: '<p>Widget</p>' } },
      ]);
      expect(resourcePack.blob?.size).toBeGreaterThan(0);
      expect(await html.blob.text()).toContain('openmaic-classroom');
      expect(offline.format).toBe('zip');
      const linked = await JSZip.loadAsync(await offline.blob.arrayBuffer());
      expect(await linked.file('classroom.html')!.async('string')).toContain('openmaic-classroom');
      expect(exportPptx).toHaveBeenCalledTimes(expectPptxSdk ? 1 : 0);
      expect(createClassroomManifest).toHaveBeenCalledTimes(expectSdk ? 3 : 0);
      expect(exportClassroomZip).toHaveBeenCalledTimes(expectSdk ? 1 : 0);
      expect(inlineHtmlAssets).toHaveBeenCalledTimes(expectSdk ? 4 : 0);
      expect(exportStandaloneHtml).toHaveBeenCalledTimes(expectSdk ? 1 : 0);
      expect(buildStandaloneZip).toHaveBeenCalledTimes(expectSdk ? 1 : 0);
    },
  );

  it('keeps the brand generator and AIGC notices on the SDK HTML path', async () => {
    const branded = await buildStandaloneHtmlExport(stage, scenes, {
      strings,
      lang: 'zh-CN',
      fetchAsset: async () => '',
      useExporterSdk: true,
      generator: '智造学堂',
      aigc: { label: '本内容由 AI 生成', provider: '智造学堂', contentId: 'stage-1' },
    });
    const html = await branded.blob.text();
    expect(html).toContain('<meta name="generator" content="智造学堂">');
    expect(html).toContain('<meta name="ai-generated" content="true">');
    expect(html).toContain('<meta name="aigc:provider" content="智造学堂">');
    expect(html).toContain('<meta name="aigc:content-id" content="stage-1">');
    expect(html).toContain('data-testid="aigc-label"');
    expect(html).not.toContain('<meta name="generator" content="OpenMAIC">');
  });

  it('preserves the app error for an oversized SDK HTML archive', async () => {
    await expect(
      buildStandaloneHtmlExport(stage, scenes, {
        strings,
        lang: 'en',
        fetchAsset: async () => '',
        useExporterSdk: true,
        format: 'zip',
        maxBytes: 1,
      }),
    ).rejects.toBeInstanceOf(StandaloneHtmlTooLargeError);
  });
});
