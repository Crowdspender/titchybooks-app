import type { Prisma, Submission } from '@prisma/client';
import { Prisma as PrismaNamespace } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { editorElementSchema, editorSceneSchema, type EditorElement, type EditorScene } from './schema';
import { PAGE_LABELS, type PageLabel } from '@/lib/constants';
import { resolveSceneDesign, validateSceneDesign, isProtectedDesign } from './design';
import { parsePinnedTemplate, type PinnedTemplate } from '@/lib/ai/template-contract';
import { AssetReferenceError, assertActiveAssetIds, lockAssetReferences, validatePinnedAssetReferences } from '@/lib/assets/references';

export type Actor = { id: string; role: string };
export type Transaction = Prisma.TransactionClient;
export class SubmissionError extends Error {
  constructor(public status: number, message: string, public details: Record<string, unknown> = {}) {
    super(message);
  }
}
export function errorResponse(error: unknown) {
  if (error instanceof AssetReferenceError) {
    return Response.json({ error: error.message }, { status: error.status });
  }
  if (error instanceof SubmissionError) {
    return Response.json({ error: error.message, ...error.details }, { status: error.status });
  }
  if (error instanceof z.ZodError || error instanceof SyntaxError) {
    return Response.json({ error: 'Invalid editor content' }, { status: 400 });
  }
  // Log enough detail to diagnose without leaking internals to the client.
  if (error && typeof error === 'object' && 'code' in error) {
    // Prisma errors carry a .code (e.g. P2022) and .meta that are invaluable.
    const pe = error as { code?: string; message?: string; meta?: unknown };
    console.error(`Submission DB error [${pe.code}]: ${pe.message}`, pe.meta ?? '');
  } else {
    console.error('Submission operation failed', error instanceof Error ? error.message : error);
  }
  return Response.json({ error: 'Unable to save this operation. Please retry.' }, { status: 500 });
}

// All scene and lifecycle writers take this lock before reading mutable state.
export async function lockSubmission(tx: Transaction, id: string, actor?: Actor) {
  // Always take the source fence before row locks, including nested template locks.
  await lockAssetReferences(tx);
  await tx.$queryRaw`SELECT "id" FROM "Submission" WHERE "id" = ${id} FOR UPDATE`;
  const submission = await tx.submission.findUnique({ where: { id } });
  if (!submission) throw new SubmissionError(404, 'Submission not found');
  if (actor && submission.userId !== actor.id && actor.role !== 'ADMIN') {
    throw new SubmissionError(403, 'Forbidden');
  }
  return submission;
}
export function requireEditable(submission: Submission) {
  if (!submission.isTemplate && submission.status !== 'DRAFT') {
    throw new SubmissionError(409, 'This submission is no longer editable');
  }
}
export function requireRevision(actual: number, expected: number) {
  if (actual !== expected) throw new SubmissionError(409,
    'A newer version was saved in another tab. Your local edits have been preserved. Reload to reconcile.',
    { revision: actual });
}

export async function canAccessAssetViaTemplate(tx: Transaction, assetId: string, userId: string) {
  const usages = await tx.templateElement.findMany({
    where: { template: { isTemplate: true, OR: [
      { status: 'APPROVED' }, { instances: { some: { userId } } },
    ] } },
    select: { elementJson: true },
  });
  const currentAccess = usages.some(({ elementJson }) => {
    try {
      const parsed = editorElementSchema.safeParse(JSON.parse(elementJson));
      return parsed.success && parsed.data.type === 'image' && parsed.data.assetId === assetId;
    } catch { return false; }
  });
  if (currentAccess) return true;
  // Match the template-elements endpoint's pre-split-storage fallback.
  const legacyTemplates = await tx.submission.findMany({
    where: { isTemplate: true, templateElements: { none: {} }, OR: [
      { status: 'APPROVED' }, { instances: { some: { userId } } },
    ] },
    select: { pages: { select: { sceneJson: true } } },
  });
  if (legacyTemplates.some(template => template.pages.some(page => {
    try {
      const parsed = editorSceneSchema.safeParse(JSON.parse(page.sceneJson));
      return parsed.success && parsed.data.elements.some(element => element.type === 'image' && element.assetId === assetId);
    } catch { return false; }
  }))) return true;
  // Frozen template sources remain authorized after the live layer changes.
  const books = await tx.submission.findMany({ where: { userId }, select: { pinnedTemplate: true, pages: { select: { sceneJson: true } } } });
  return books.some(book => {
    if (parsePinnedTemplate(book.pinnedTemplate)?.pages.some(page =>
      page.elements.some(element => element.type === 'image' && element.assetId === assetId))) return true;
    // Detachment materializes an authorized template image into owned scenes.
    return book.pages.some(page => {
      try {
        const parsed = editorSceneSchema.safeParse(JSON.parse(page.sceneJson));
        return parsed.success && parsed.data.elements.some(element => element.type === 'image' && element.assetId === assetId);
      } catch { return false; }
    });
  });
}

export async function validateSceneAssets(tx: Transaction, scenes: EditorScene[], actor: Actor) {
  const ids = [...new Set(scenes.flatMap(scene => scene.elements.flatMap(el => el.type === 'image' ? [el.assetId] : [])))];
  const assets = await assertActiveAssetIds(tx, ids);
  for (const asset of assets) {
    if (asset.userId !== actor.id && actor.role !== 'ADMIN' &&
        !await canAccessAssetViaTemplate(tx, asset.id, actor.id)) {
      throw new SubmissionError(403, 'An image is not accessible to this account');
    }
  }
  return assets;
}

/**
 * A pin supplies the *locked* template layer, so it only makes sense while the
 * book is still an instance of its template. Detaching materializes those
 * elements into the book's own scenes; applying the pin afterwards would render
 * every element twice and fail the duplicate-id guard in mergedPages().
 */
function hasPinnedScenes(submission: Pick<Submission, 'templateId' | 'pinnedTemplate'>): boolean {
  return submission.templateId !== null && submission.pinnedTemplate !== null;
}

export async function mergedPages(tx: Transaction, submission: Submission) {
  const pages = await tx.submissionPage.findMany({ where: { submissionId: submission.id }, orderBy: { order: 'asc' } });
  if (pages.length !== 8 || PAGE_LABELS.some(label => !pages.some(page => page.pageLabel === label))) {
    throw new SubmissionError(400, 'All eight unique pages are required');
  }
  const pinned = hasPinnedScenes(submission) ? parsePinnedTemplate(submission.pinnedTemplate) : null;
  const templateId = submission.isTemplate ? submission.id : submission.templateId;
  // A pinned AI book carries its own copy of the template scenes, so editing or
  // unpublishing the source template can no longer change it.
  let elementRows: Array<{ pageLabel: string; elementJson: string }> | null = null;
  if (!pinned) {
    // Lock the template too, so a multi-page edit cannot change the frozen input mid-snapshot.
    if (templateId && templateId !== submission.id) await lockSubmission(tx, templateId);
    elementRows = templateId ? await tx.templateElement.findMany({ where: { templateId }, orderBy: { order: 'asc' } }) : [];
  }
  const pinnedByPage = new Map(pinned?.pages.map(page => [page.pageLabel as PageLabel, page]) ?? []);
  return pages.map(page => {
    const scene = editorSceneSchema.parse(JSON.parse(page.sceneJson));
    const pinnedPage = pinnedByPage.get(page.pageLabel as PageLabel);
    const elements = pinned
      ? (pinnedPage?.elements ?? [])
      : (elementRows ?? [])
          .filter(row => row.pageLabel === page.pageLabel)
          .map(row => editorElementSchema.parse(JSON.parse(row.elementJson)));
    const overrides = scene.templateTextOverrides ?? {};
    for (const key of Object.keys(overrides)) {
      if (!elements.some(el => el.id === key && el.type === 'text')) throw new SubmissionError(400, 'Template text has changed; reopen this draft.');
    }
    let merged: EditorScene;
    try { merged = editorSceneSchema.parse(resolveSceneDesign(scene, elements, pinnedPage?.backgroundColor)); }
    catch (error) { throw new SubmissionError(400, error instanceof Error ? error.message : 'Invalid formatting'); }
    if (new Set(merged.elements.map(el => el.id)).size !== merged.elements.length) {
      throw new SubmissionError(400, 'Duplicate element identifiers');
    }
    return { pageLabel: page.pageLabel as PageLabel, scene: merged };
  });
}

export async function saveTitle(id: string, actor: Actor, title: string | null, revision: number) {
  return prisma.$transaction(async tx => {
    const submission = await lockSubmission(tx, id, actor);
    requireEditable(submission);
    requireRevision(submission.revision, revision);
    return tx.submission.update({ where: { id }, data: { title, revision: { increment: 1 } } });
  });
}

export async function savePage(id: string, label: PageLabel, actor: Actor, input: unknown, revision: number) {
  const scene = editorSceneSchema.parse(input);
  if (new Set(scene.elements.map(el => el.id)).size !== scene.elements.length) throw new SubmissionError(400, 'Duplicate element identifiers');
  return prisma.$transaction(async tx => {
    const submission = await lockSubmission(tx, id, actor);
    requireEditable(submission);
    if (submission.mode !== 'EDITOR' && !submission.isTemplate) throw new SubmissionError(400, 'Not an editor draft');
    const page = await tx.submissionPage.findUnique({ where: { submissionId_pageLabel: { submissionId: id, pageLabel: label } } });
    if (!page) throw new SubmissionError(404, 'Page not found');
    requireRevision(page.revision, revision);
    if (!submission.isTemplate) {
      const previous = editorSceneSchema.parse(JSON.parse(page.sceneJson));
      if (scene.page.widthPx !== previous.page.widthPx || scene.page.heightPx !== previous.page.heightPx) throw new SubmissionError(400, 'Page geometry is fixed');
      const byId = new Map(previous.elements.map(element => [element.id, element]));
      for (const element of scene.elements) {
        const old = byId.get(element.id);
        for (const key of (submission.templateId ? ['designRole', 'stylePolicy', 'paletteBinding'] as const : [])) {
          if (JSON.stringify(element[key]) !== JSON.stringify(old?.[key])) throw new SubmissionError(400, 'Design roles and permissions are template-owned');
        }
      }
    }
    await validateSceneAssets(tx, [scene], actor);
    let stored = scene;
    if (submission.isTemplate) {
      try { stored = resolveSceneDesign(scene); }
      catch (error) { throw new SubmissionError(400, error instanceof Error ? error.message : 'Invalid formatting'); }
      await tx.templateElement.deleteMany({ where: { templateId: id, pageLabel: label } });
      await tx.templateElement.createMany({ data: stored.elements.map((el, order) => ({
        templateId: id, pageLabel: label, order, elementJson: JSON.stringify(el),
      })) });
      stored = { version: stored.version, page: stored.page, elements: [] };
      await tx.submission.update({ where: { id }, data: { version: { increment: 1 } } });
    } else if (submission.templateId) {
      // A pinned book validates against its own frozen scenes: the live
      // template may have been edited or unpublished since it was composed.
      const pinned = hasPinnedScenes(submission) ? parsePinnedTemplate(submission.pinnedTemplate) : null;
      let elements: ReturnType<typeof editorElementSchema.parse>[];
      if (pinned) {
        elements = pinned.pages.find(page => page.pageLabel === label)?.elements ?? [];
      } else {
        await lockSubmission(tx, submission.templateId);
        const rows = await tx.templateElement.findMany({ where: { templateId: submission.templateId, pageLabel: label } });
        elements = rows.map(row => editorElementSchema.parse(JSON.parse(row.elementJson)));
      }
      if (elements.length + scene.elements.length > 100 || scene.elements.some(el => elements.some(te => te.id === el.id))) {
        throw new SubmissionError(400, 'Template element collision or per-page limit exceeded');
      }
      for (const key of Object.keys(scene.templateTextOverrides ?? {})) {
        const target = elements.find(el => el.id === key && el.type === 'text');
        if (!target) throw new SubmissionError(400, 'Invalid template text override');
        if ((target.locked || isProtectedDesign(target)) && target.type === 'text' && scene.templateTextOverrides![key] !== target.text) throw new SubmissionError(400, 'Template branding and locked text are protected');
      }
      try { validateSceneDesign(scene, elements); resolveSceneDesign(scene, elements); }
      catch (error) { throw new SubmissionError(400, error instanceof Error ? error.message : 'Invalid formatting'); }
    } else {
      if (Object.keys(scene.templateStyleOverrides ?? {}).length) throw new SubmissionError(400, 'This draft has no template');
      try { validateSceneDesign(scene); resolveSceneDesign(scene); }
      catch (error) { throw new SubmissionError(400, error instanceof Error ? error.message : 'Invalid formatting'); }
      const { templateTextOverrides: _text, templateStyleOverrides: _style, ...userScene } = scene;
      void _text; void _style;
      stored = userScene;
    }
    return tx.submissionPage.update({ where: { id: page.id }, data: {
      sceneJson: JSON.stringify(stored), revision: { increment: 1 },
    } });
  }, { timeout: 15000 });
}

/**
 * Add same-transaction composition support to the AI pipeline: the caller can
 * pass an existing transaction so creating/updating the submission commits
 * together with the job's lease-fenced stage advance.
 */
export interface CreateInstanceOptions {
  tx?: Transaction;
  /** Frozen template scenes + manifest captured at CONCEPT time. */
  pinnedTemplate?: PinnedTemplate;
  /** Pipeline-generated artwork added to the instance user layer. */
  coverElements?: Partial<Record<PageLabel, Extract<EditorElement, { type: 'image' }>>>;
}

/**
 * Atomically create a template instance whose pages carry AI-generated text
 * overrides. Server-side sibling of POST /api/submissions/from-template, but
 * override-aware and single-transaction so the autonomous pipeline can create
 * a fully populated draft in one shot.
 *
 * `overrides` maps pageLabel -> (templateTextElementId -> replacement text).
 * Every override key must reference a text-type slot on that page. The
 * instance starts as an empty user layer; overrides are stored in
 * `templateTextOverrides` and merged at render-snapshot time by mergedPages().
 */
export async function createInstanceWithOverrides(
  actor: Actor,
  templateId: string,
  title: string,
  overrides: Record<string, Record<string, string>>,
  options: CreateInstanceOptions = {},
): Promise<string> {
  const run = async (tx: Transaction): Promise<string> => {
    const template = await lockSubmission(tx, templateId);
    const pinned = options.pinnedTemplate ?? null;
    // A pinned book is self-contained: unpublishing or editing the source
    // template must not change a book that already exists.
    if (!template.isTemplate || (!pinned && template.status !== 'APPROVED')) {
      throw new SubmissionError(404, 'Template not found or not published');
    }
    if (pinned) await validatePinnedAssetReferences(tx, { pinnedTemplate: pinned });
    else await validateSceneAssets(tx, (await mergedPages(tx, template)).map(page => page.scene), actor);
    const templatePages = await tx.submissionPage.findMany({ where: { submissionId: templateId }, orderBy: { order: 'asc' } });
    if (templatePages.length !== 8 || PAGE_LABELS.some(label => !templatePages.some(page => page.pageLabel === label))) {
      throw new SubmissionError(400, 'Template is missing pages');
    }
    // Override keys are element ids inside elementJson (see mergedPages/savePage),
    // not TemplateElement row ids. Build elementId -> pageLabel for text slots.
    const textSlotPage = new Map<string, string>();
    const templateElementIds = new Set<string>();
    if (pinned) {
      for (const page of pinned.pages) {
        for (const el of page.elements) {
          templateElementIds.add(el.id);
          if (el.type === 'text') textSlotPage.set(el.id, page.pageLabel);
        }
      }
    } else {
      const elements = await tx.templateElement.findMany({ where: { templateId }, orderBy: { order: 'asc' } });
      for (const row of elements) {
        const parsed = editorElementSchema.safeParse(JSON.parse(row.elementJson));
        if (parsed.success) {
          templateElementIds.add(parsed.data.id);
          if (parsed.data.type === 'text') textSlotPage.set(parsed.data.id, row.pageLabel);
        }
      }
    }
    // Validate every override references a text element on the matching page.
    for (const [pageLabel, pageOverrides] of Object.entries(overrides)) {
      for (const elementId of Object.keys(pageOverrides)) {
        if (textSlotPage.get(elementId) !== pageLabel) {
          throw new SubmissionError(400, `Unknown or mismatched template text element ${elementId} on ${pageLabel}`);
        }
      }
    }
    const pinnedByPage = new Map(pinned?.pages.map(page => [page.pageLabel, page]) ?? []);
    const instancePages = templatePages.map(page => {
      const templateScene = editorSceneSchema.parse(JSON.parse(page.sceneJson));
      const pinnedPage = pinnedByPage.get(page.pageLabel as PageLabel);
      const pageOverrides = overrides[page.pageLabel] ?? {};
      const coverElement = options.coverElements?.[page.pageLabel as PageLabel];
      if (coverElement && templateElementIds.has(coverElement.id)) {
        throw new SubmissionError(400, `Template element collision on ${page.pageLabel}`);
      }
      const instanceScene = editorSceneSchema.parse({
        version: templateScene.version,
        page: pinnedPage ? { ...templateScene.page, backgroundColor: pinnedPage.backgroundColor } : templateScene.page,
        elements: coverElement ? [coverElement] : [],
        ...(Object.keys(pageOverrides).length > 0 ? { templateTextOverrides: pageOverrides } : {}),
      });
      return { pageLabel: page.pageLabel, order: page.order, sceneJson: JSON.stringify(instanceScene) };
    });
    await validateSceneAssets(tx, instancePages.map(page => editorSceneSchema.parse(JSON.parse(page.sceneJson))), actor);
    const submission = await tx.submission.create({
      data: {
        userId: actor.id,
        mode: 'EDITOR',
        title,
        status: 'DRAFT',
        aiGenerated: true,
        templateId: template.id,
        templateVersion: template.version,
        ...(pinned ? { pinnedTemplate: pinned as unknown as PrismaNamespace.InputJsonValue } : {}),
        pages: { create: instancePages },
      },
    });
    return submission.id;
  };
  if (options.tx) return run(options.tx);
  return prisma.$transaction(run, { timeout: 20000 });
}

/**
 * Rewrite the text overrides of an existing AI-generated template instance in
 * place and return it to DRAFT so it can be re-rendered. Used by the pipeline
 * when a QA retry regenerates content without creating a duplicate submission.
 *
 * Both artifacts and their previews are invalidated here: a repaired book must
 * never be approved against the previous revision's PDFs.
 */
export async function rewriteInstanceOverrides(
  id: string,
  overrides: Record<string, Record<string, string>>,
  options: { tx?: Transaction; title?: string } = {},
): Promise<void> {
  const run = async (tx: Transaction): Promise<void> => {
    const submission = await lockSubmission(tx, id);
    if (!submission.aiGenerated || submission.mode !== 'EDITOR') {
      throw new SubmissionError(400, 'Not an AI-generated editor instance');
    }
    const pages = await tx.submissionPage.findMany({ where: { submissionId: id }, orderBy: { order: 'asc' } });
    for (const page of pages) {
      const scene = editorSceneSchema.parse(JSON.parse(page.sceneJson));
      const pageOverrides = overrides[page.pageLabel] ?? {};
      const updated = editorSceneSchema.parse({ ...scene, elements: scene.elements, templateTextOverrides: pageOverrides });
      await tx.submissionPage.update({ where: { id: page.id }, data: {
        sceneJson: JSON.stringify(updated), revision: { increment: 1 },
        previewS3Key: null, renderedPageS3Key: null,
      } });
    }
    await tx.submission.update({ where: { id }, data: {
      status: 'DRAFT',
      pdfS3Key: null,
      readingPdfS3Key: null,
      artifactManifest: PrismaNamespace.JsonNull,
      revision: { increment: 1 },
      ...(options.title !== undefined ? { title: options.title } : {}),
    } });
  };
  if (options.tx) return run(options.tx);
  await prisma.$transaction(run, { timeout: 20000 });
}

/** Title cap shared with the create/title endpoints. */
const MAX_TITLE_CHARS = 120;
const COPY_SUFFIX = ' (copy)';

/**
 * Copy an editor book into a fresh DRAFT owned by the actor.
 *
 * An approved book is immutable by contract: its PDFs are the artifacts QA
 * signed off and the ones an order charges for, so editing it in place would
 * invalidate both. "Open in editor" therefore opens a copy and leaves the
 * finished book — and any order pointing at it — untouched. Template links and
 * the pinned scenes travel with the copy, so the design stays locked and the
 * copy renders identically to the book it came from.
 */
export async function duplicateAsDraft(id: string, actor: Actor, options: { revisedEdition?: boolean; tx?: Transaction } = {}): Promise<string> {
  const run = async (tx: Transaction) => {
    const source = await lockSubmission(tx, id, actor);
    if (options.revisedEdition && (source.userId !== actor.id || source.status !== 'APPROVED' ||
        !await tx.publicationVersion.findUnique({ where: { sourceSubmissionId_sourceRevision: { sourceSubmissionId: id, sourceRevision: source.revision } } }))) {
      throw new SubmissionError(409, 'A revised edition requires your own registered, approved book');
    }
    if (source.isTemplate) throw new SubmissionError(400, 'Templates cannot be opened as an editor draft');
    if (source.mode !== 'EDITOR') {
      throw new SubmissionError(400, 'Only editor books can be opened in the editor');
    }
    const pages = await tx.submissionPage.findMany({
      where: { submissionId: id },
      orderBy: { order: 'asc' },
      select: { pageLabel: true, order: true, sceneJson: true },
    });
    const scenes = pages.map(page => editorSceneSchema.parse(JSON.parse(page.sceneJson)));
    // Authorize exactly what the copy stores: its own page scenes. Inspect only
    // the template slot IDs here; merging the source would reject the stale
    // overrides that this copy is specifically intended to repair.
    await validateSceneAssets(tx, scenes, actor);
    const textSlotsByPage = new Map<string, Set<string>>();
    if (source.templateId) {
      // An unparsable pinned manifest falls back to the live template rows.
      const pinnedTemplate = parsePinnedTemplate(source.pinnedTemplate);
      if (pinnedTemplate) {
        for (const page of pinnedTemplate.pages) {
          const slots = textSlotsByPage.get(page.pageLabel) ?? new Set<string>();
          for (const element of page.elements) if (element.type === 'text') slots.add(element.id);
          textSlotsByPage.set(page.pageLabel, slots);
        }
      } else {
        await lockSubmission(tx, source.templateId);
        const rows = await tx.templateElement.findMany({ where: { templateId: source.templateId }, orderBy: { order: 'asc' } });
        for (const row of rows) {
          const element = editorElementSchema.parse(JSON.parse(row.elementJson));
          if (element.type !== 'text') continue;
          const slots = textSlotsByPage.get(row.pageLabel) ?? new Set<string>();
          slots.add(element.id);
          textSlotsByPage.set(row.pageLabel, slots);
        }
      }
    }
    const copiedPages = pages.map((page, index) => {
      const scene = scenes[index], overrides = scene.templateTextOverrides;
      if (!overrides || !Object.keys(overrides).length) return page;
      const slots = textSlotsByPage.get(page.pageLabel) ?? new Set<string>();
      const retained = Object.fromEntries(Object.entries(overrides).filter(([elementId]) => slots.has(elementId)));
      if (Object.keys(retained).length === Object.keys(overrides).length) return page;
      const { templateTextOverrides: _discarded, ...rest } = scene;
      void _discarded;
      return { ...page, sceneJson: JSON.stringify(Object.keys(retained).length ? { ...rest, templateTextOverrides: retained } : rest) };
    });
    const baseTitle = source.title?.trim();
    const copy = await tx.submission.create({
      data: {
        userId: actor.id,
        mode: source.mode,
        // Keep the source recognisable in the library, inside the title cap.
        title: options.revisedEdition ? source.title : baseTitle
          ? `${baseTitle.slice(0, MAX_TITLE_CHARS - COPY_SUFFIX.length)}${COPY_SUFFIX}`
          : null,
        ...(options.revisedEdition ? { rootSubmissionId: source.rootSubmissionId ?? source.id } : {}),
        status: 'DRAFT',
        templateId: source.templateId,
        templateVersion: source.templateVersion,
        aiGenerated: source.aiGenerated,
        // Only an instance still linked to its template needs the frozen
        // scenes; a detached book already carries them in its own pages.
        ...(source.templateId && source.pinnedTemplate
          ? { pinnedTemplate: source.pinnedTemplate as PrismaNamespace.InputJsonValue }
          : {}),
        // Artifacts (pdfS3Key, previews, revision, QA flags) are deliberately
        // not copied: the copy has never been rendered or approved.
        pages: { create: copiedPages.map((page) => ({
          pageLabel: page.pageLabel,
          order: page.order,
          sceneJson: page.sceneJson,
        })) },
      },
      select: { id: true },
    });
    return copy.id;
  };
  if (options.tx) return run(options.tx);
  return prisma.$transaction(run, { timeout: 20000 });
}
