/** Worker 锚点、高亮搬移、正文保存与图片遮挡动作处理器。 */
import { parseAssetEmbed } from '../../core/image-occlusion';
import {
  highlightMovePublication,
  type ImageOcclusionPublication,
  readAnchorSet,
  readDirectedHighlight,
  readHighlightConversion,
  readHighlightMove,
  readHighlightMoveUndo,
  readHighlightRemoval,
  readOcclusionInput,
  readOcclusionUndo,
  readSaveInput,
  signedHighlightMove,
} from '../../data/contracts';
import { asStr, type WorkerHandlers } from '../context';
import { withReadingPointSave } from '../../sync/content-sync';
import { resolveReadingPointPatchNames } from '../../data/repositories';

export const ANCHOR_HANDLERS: WorkerHandlers<{
  anchors: { repository: 'anchors' };
  setAnchor: { repository: 'setAnchor' };
  setDirectedHighlight: {
    repository: 'transaction' | 'setDirectedHighlight';
    relations: 'addPrerequisite';
    study: 'invalidate';
  };
  removeHighlight: { repository: 'removeHighlight' };
  pasteHighlight: {
    repository: 'pasteHighlight' | 'getNode';
    study: 'register' | 'hierarchyChanged';
    directory: 'invalidate';
  };
  undoHighlightPaste: {
    repository: 'undoHighlightPaste' | 'getNode';
    study: 'register' | 'hierarchyChanged';
    directory: 'invalidate';
  };
  save: { repository: 'save'; points: 'save'; study: 'register' | 'invalidate'; ops: 'scheduleFtsFlush' };
  convertHighlight: { relations: 'convertHighlight'; study: 'invalidate' };
  saveImageOcclusion: {
    study: 'register' | 'invalidate';
    directory: 'invalidate';
    ops: 'saveImageOcclusion' | 'savedOcclusionCards';
  };
  undoImageOcclusion: {
    study: 'invalidate';
    directory: 'invalidate';
    ops: 'validateOcclusionUndo' | 'undoImageOcclusion' | 'savedOcclusionCards';
  };
}> = {
  anchors: (ctx, _payload, body) => ctx.repository.anchors(asStr(body.id)),
  setAnchor: (ctx, payload) => ctx.repository.setAnchor(readAnchorSet(payload)),
  setDirectedHighlight: (ctx, payload) => {
    const input = readDirectedHighlight(payload);
    const result = ctx.repository.transaction(() => {
      if (input.prerequisite === 'parent' || input.prerequisite === 'child')
        ctx.relations.addPrerequisite(input.sourceId, input.targetId, input.prerequisite);
      return ctx.repository.setDirectedHighlight(input);
    });
    if (input.prerequisite) ctx.study.invalidate();
    return result;
  },
  removeHighlight: (ctx, payload) => ctx.repository.removeHighlight(readHighlightRemoval(payload)),
  pasteHighlight: async (ctx, payload) => {
    const input = readHighlightMove(payload);
    const pasted = ctx.repository.pasteHighlight(input);
    const result = highlightMovePublication(
      { ...pasted, undo: signedHighlightMove(pasted.undo) },
      ctx.repository.getNode(input.targetId)!,
      pasted.undo,
    );
    ctx.study.register(input.targetId);
    ctx.directory.invalidate();
    await ctx.study.hierarchyChanged();
    return result;
  },
  undoHighlightPaste: async (ctx, payload) => {
    const undo = readHighlightMoveUndo(payload);
    const restored = ctx.repository.undoHighlightPaste(undo);
    const result = highlightMovePublication(restored, ctx.repository.getNode(undo.targetId)!, undo);
    ctx.study.register(undo.targetId);
    ctx.directory.invalidate();
    await ctx.study.hierarchyChanged();
    return result;
  },
  save: (ctx, payload, body) => {
    const input = readSaveInput(payload);
    const patch = body.readingPointChange;
    const change =
      patch && typeof patch === 'object' && !Array.isArray(patch)
        ? (patch as { value?: unknown; before?: unknown; restoreNames?: boolean })
        : undefined;
    // 正文撤销恢复历史快照的原名，仍由同一事务核对修订和完整点位前态。
    const value =
      change &&
      (change.restoreNames === true ? change.value : resolveReadingPointPatchNames(change.value, change.before));
    const readingPointChange = change ? { ...change, value } : patch;
    const result =
      readingPointChange === undefined
        ? ctx.repository.save(input)
        : withReadingPointSave(
            ctx.repository,
            input.id,
            () => ctx.repository.save(input),
            readingPointChange,
            input.revision,
          );
    ctx.study.register(input.id);
    ctx.study.invalidate();
    ctx.ops.scheduleFtsFlush();
    if (change && value !== change.value && Array.isArray(value))
      return { ...result, pointNames: value.map(point => point.name) };
    return result;
  },
  saveImageOcclusion: (ctx, payload) => {
    const input = readOcclusionInput(payload);
    const undo = ctx.ops.saveImageOcclusion(input, id => ctx.study.register(id));
    const publication: ImageOcclusionPublication = {
      undo: { ...undo, sourceId: input.id, assetId: parseAssetEmbed(input.token)!.assetId },
      saved: ctx.ops.savedOcclusionCards(undo.changes),
      parents: undo.created.length ? [input.id] : [],
    };
    ctx.directory.invalidate();
    ctx.study.invalidate();
    return publication;
  },
  undoImageOcclusion: (ctx, payload) => {
    const undo = readOcclusionUndo(payload);
    const parents = ctx.ops.validateOcclusionUndo(undo);
    ctx.ops.undoImageOcclusion(undo);
    const publication: ImageOcclusionPublication = {
      saved: ctx.ops.savedOcclusionCards(undo.changes),
      parents,
    };
    ctx.directory.invalidate();
    ctx.study.invalidate();
    return publication;
  },
  convertHighlight: (ctx, payload) => {
    const result = ctx.relations.convertHighlight(readHighlightConversion(payload));
    if (result) ctx.study.invalidate();
    return result;
  },
};
