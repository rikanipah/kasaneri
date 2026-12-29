/** 训练批处理请求解析：优化批次输入与中止控制校验。 */
import type { OptimizationBatchInput, OptimizationDraftInput, TrainingControl } from '../../core/optimization-batch';
import { invalidStudyRequest, studyRecord, type UnknownObject } from '../../data/contracts';

export function batchInput(payload: unknown, body: UnknownObject): OptimizationBatchInput;
export function batchInput(payload: unknown, body: UnknownObject, draft: true): OptimizationDraftInput;
export function batchInput(payload: unknown, body: UnknownObject, draft = false): OptimizationDraftInput {
  if (!studyRecord(payload)) invalidStudyRequest();
  const { action, token } = body;
  if (action === 'status' && Object.keys(body).length === 1) return { action };
  if (
    draft &&
    (action === 'preview' || action === 'confirm' || action === 'restart') &&
    Object.keys(body).length === 2 &&
    typeof token === 'string' &&
    token.length > 0 &&
    token.length <= 64
  )
    return { action, token };
  if (
    (action !== 'start' && action !== 'resume' && action !== 'step' && action !== 'discard') ||
    typeof token !== 'string' ||
    token.length > 64 ||
    Object.keys(body).length !== 2
  )
    invalidStudyRequest();
  return { action, token };
}

export function batchTask(body: UnknownObject): { input: UnknownObject; control?: TrainingControl } {
  const { trainingControl, ...input } = body;
  if (trainingControl === undefined) return { input };
  if (
    input.action !== 'step' ||
    !studyRecord(trainingControl) ||
    typeof trainingControl.id !== 'string' ||
    !(trainingControl.flag instanceof Int32Array) ||
    !(trainingControl.flag.buffer instanceof SharedArrayBuffer) ||
    trainingControl.flag.length !== 1
  )
    invalidStudyRequest();
  return { input, control: { id: trainingControl.id, flag: trainingControl.flag } };
}
