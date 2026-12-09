import { Address, BigInt } from "@graphprotocol/graph-ts";
import { Deposit, Withdraw, Transfer } from "../generated/PrizeVault/PrizeVault";
import {
  Deposit as DepositEntity,
  Withdrawal,
  VaultAccount,
  ShareTransfer,
} from "../generated/schema";
import { eventId } from "./lib/helpers";

function loadOrCreateAccount(owner: Address): VaultAccount {
  const id = owner.toHexString();
  let acc = VaultAccount.load(id);
  if (acc === null) {
    acc = new VaultAccount(id);
    acc.owner = owner;
    acc.totalDeposited = BigInt.fromI32(0);
    acc.totalWithdrawn = BigInt.fromI32(0);
    acc.depositCount = 0;
    acc.withdrawalCount = 0;
    acc.lastActive = BigInt.fromI32(0);
  }
  return acc;
}

export function handleDeposit(event: Deposit): void {
  const id = eventId(event);
  let dep = DepositEntity.load(id);
  if (dep === null) {
    dep = new DepositEntity(id);
  }
  // Deposit 事件在 ABI 中第一个参数名为 sender（即 msg.sender / caller）
  dep.caller = event.params.sender;
  dep.owner = event.params.owner;
  dep.assets = event.params.assets;
  dep.shares = event.params.shares;
  dep.timestamp = event.block.timestamp;
  dep.blockNumber = event.block.number;
  dep.txHash = event.transaction.hash;
  dep.save();

  const acc = loadOrCreateAccount(event.params.owner);
  acc.totalDeposited = acc.totalDeposited.plus(event.params.assets);
  acc.depositCount = acc.depositCount + 1;
  acc.lastActive = event.block.timestamp;
  acc.save();
}

export function handleWithdraw(event: Withdraw): void {
  const id = eventId(event);
  let w = Withdrawal.load(id);
  if (w === null) {
    w = new Withdrawal(id);
  }
  // Withdraw 事件在 ABI 中第一个参数名为 sender（即 msg.sender / caller）
  w.caller = event.params.sender;
  w.receiver = event.params.receiver;
  w.owner = event.params.owner;
  w.assets = event.params.assets;
  w.shares = event.params.shares;
  w.timestamp = event.block.timestamp;
  w.blockNumber = event.block.number;
  w.txHash = event.transaction.hash;
  w.save();

  const acc = loadOrCreateAccount(event.params.owner);
  acc.totalWithdrawn = acc.totalWithdrawn.plus(event.params.assets);
  acc.withdrawalCount = acc.withdrawalCount + 1;
  acc.lastActive = event.block.timestamp;
  acc.save();
}

export function handleTransfer(event: Transfer): void {
  const id = eventId(event);
  let t = ShareTransfer.load(id);
  if (t === null) {
    t = new ShareTransfer(id);
  }
  t.from = event.params.from;
  t.to = event.params.to;
  t.value = event.params.value;
  t.timestamp = event.block.timestamp;
  t.blockNumber = event.block.number;
  t.txHash = event.transaction.hash;
  t.save();
}
