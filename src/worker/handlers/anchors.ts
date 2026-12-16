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
  savedOcclusionCards,
  signedHighlightMove,
  validateOcclusionUndo,
} from '../../data/contracts';
import { saveImageOcclusion, undoImageOcclusion } from '../../data/image-occlusion';
import { asStr, type WorkerActionHandler } from '../context';
import { withReadingPointSave } from '../../sync/content-sync';

export const ANCHOR_HANDLERS: { [key: string]: WorkerActionHandler } = {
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
    const result =
      body.readingPointChange === undefined
        ? ctx.repository.save(input)
        : withReadingPointSave(ctx.repository, input.id, () => ctx.repository.save(input), body.readingPointChange);
    ctx.study.register(input.id);
    ctx.study.invalidate();
    ctx.ops.scheduleFtsFlush();
    return result;
  },
  saveImageOcclusion: (ctx, payload) => {
    const input = readOcclusionInput(payload);
    const undo = saveImageOcclusion(ctx.repository, input, id => ctx.study.register(id));
    const publication: ImageOcclusionPublication = {
      undo: { ...undo, sourceId: input.id, assetId: parseAssetEmbed(input.token)!.assetId },
      saved: savedOcclusionCards(ctx.repository, undo.changes),
      parents: undo.created.length ? [input.id] : [],
    };
    ctx.directory.invalidate();
    ctx.study.invalidate();
    return publication;
  },
  undoImageOcclusion: (ctx, payload) => {
    const undo = readOcclusionUndo(payload);
    const parents = validateOcclusionUndo(ctx.repository, undo);
    undoImageOcclusion(ctx.repository, undo);
    const publication: ImageOcclusionPublication = {
      saved: savedOcclusionCards(ctx.repository, undo.changes),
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
