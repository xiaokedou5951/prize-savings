import { ethereum } from "@graphprotocol/graph-ts";

/** 用 txHash + logIndex 构造实体 id，保证同一笔交易内多个同类事件唯一。 */
export function eventId(event: ethereum.Event): string {
  return event.transaction.hash.toHexString() + "-" + event.logIndex.toString();
}
