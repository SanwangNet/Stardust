export type ContextSelection = {
  short: {id:string;channelId:string;conversationId:string}[];
  long: {id:string;channelId:string;conversationId:string}[];
  grantIds:string[];
  excludedByPermission: {short:number;long:number};
  triggerOccurrences:number;
};
export type ContextModelObserver = (bytes:number, error?:string, runId?:string) => void;

export class ContextCapacityError extends Error {
  constructor(readonly bytes:number, readonly selection?:ContextSelection) { super("CONTEXT_TOO_LARGE"); }
}
