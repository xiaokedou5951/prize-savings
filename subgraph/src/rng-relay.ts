import { BigInt } from "@graphprotocol/graph-ts";
import {
  DrawRequested,
  DrawFulfilled,
  DrawFailed,
} from "../generated/RngRelay/RngRelay";
import { DrawRequest, Draw } from "../generated/schema";

export function handleDrawRequested(event: DrawRequested): void {
  const requestId = event.params.requestId;
  const id = requestId.toString();
  let req = DrawRequest.load(id);
  if (req === null) {
    req = new DrawRequest(id);
  }
  req.requestId = requestId;
  req.status = "pending";
  req.requestedAt = event.block.timestamp;
  req.save();
}

export function handleDrawFulfilled(event: DrawFulfilled): void {
  const requestId = event.params.requestId;
  const drawId = event.params.drawId;
  const reqId = requestId.toString();
  const drawIdStr = drawId.toString();

  let req = DrawRequest.load(reqId);
  if (req === null) {
    req = new DrawRequest(reqId);
    req.requestId = requestId;
    req.requestedAt = event.block.timestamp;
  }
  req.status = "fulfilled";
  req.drawId = drawId.toI32();
  req.randomNumber = event.params.randomNumber;
  req.fulfilledAt = event.block.timestamp;
  req.draw = drawIdStr;

  // DrawAwarded 通常在同一笔回调里先于 DrawFulfilled 触发；兜底 load-or-create 防乱序
  let draw = Draw.load(drawIdStr);
  if (draw === null) {
    draw = new Draw(drawIdStr);
    draw.drawId = drawId.toI32();
    draw.winningRandomNumber = event.params.randomNumber;
    draw.drawAmount = BigInt.fromI32(0);
    draw.timestamp = event.block.timestamp;
    draw.blockNumber = event.block.number;
    draw.txHash = event.transaction.hash;
  }
  draw.request = reqId;
  draw.save();
  req.save();
}

export function handleDrawFailed(event: DrawFailed): void {
  const requestId = event.params.requestId;
  const id = requestId.toString();
  let req = DrawRequest.load(id);
  if (req === null) {
    req = new DrawRequest(id);
    req.requestId = requestId;
    req.requestedAt = event.block.timestamp;
  }
  req.status = "failed";
  req.randomNumber = event.params.randomNumber;
  req.save();
}
