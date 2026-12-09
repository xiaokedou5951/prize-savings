import { Liquidation } from "../generated/LiquidationPair/LiquidationPair";
import { Liquidation as LiquidationEntity } from "../generated/schema";
import { eventId } from "./lib/helpers";

export function handleLiquidation(event: Liquidation): void {
  const id = eventId(event);
  let entity = LiquidationEntity.load(id);
  if (entity === null) {
    entity = new LiquidationEntity(id);
  }
  entity.sender = event.params.sender;
  entity.receiver = event.params.receiver;
  entity.amountIn = event.params.amountIn;
  entity.amountOut = event.params.amountOut;
  entity.timestamp = event.block.timestamp;
  entity.blockNumber = event.block.number;
  entity.txHash = event.transaction.hash;
  entity.save();
}
