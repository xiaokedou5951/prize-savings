import {
  DrawAwarded,
  PrizeClaimed,
  DrawManagerSet,
} from "../generated/PrizePool/PrizePool";
import { Draw, PrizeClaim, ProtocolState } from "../generated/schema";

export function handleDrawAwarded(event: DrawAwarded): void {
  const drawId = event.params.drawId;
  const id = drawId.toString();
  let draw = Draw.load(id);
  if (draw === null) {
    draw = new Draw(id);
  }
  draw.drawId = drawId.toI32();
  draw.winningRandomNumber = event.params.winningRandomNumber;
  draw.drawAmount = event.params.drawAmount;
  draw.timestamp = event.block.timestamp;
  draw.blockNumber = event.block.number;
  draw.txHash = event.transaction.hash;
  draw.save();
}

export function handlePrizeClaimed(event: PrizeClaimed): void {
  const drawId = event.params.drawId;
  const id =
    drawId.toString() +
    "-" +
    event.params.tier.toString() +
    "-" +
    event.params.winner.toHexString() +
    "-" +
    event.logIndex.toString();
  let claim = PrizeClaim.load(id);
  if (claim === null) {
    claim = new PrizeClaim(id);
  }
  claim.draw = drawId.toString();
  claim.drawId = drawId.toI32();
  // tier 在 ABI 中是 uint8，graph-ts 映射为原生 i32，直接赋值即可
  claim.tier = event.params.tier;
  claim.winner = event.params.winner;
  claim.amount = event.params.amount;
  claim.timestamp = event.block.timestamp;
  claim.blockNumber = event.block.number;
  claim.txHash = event.transaction.hash;
  claim.save();
}

export function handleDrawManagerSet(event: DrawManagerSet): void {
  let state = ProtocolState.load("1");
  if (state === null) {
    state = new ProtocolState("1");
  }
  state.drawManager = event.params.drawManager;
  state.updatedAt = event.block.timestamp;
  state.save();
}
