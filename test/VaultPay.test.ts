import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

const parse = ethers.parseEther;
const ZERO_HASH = ethers.ZeroHash;
const Status = {
  None: 0,
  Created: 1,
  Claimed: 2,
  Cancelled: 3
} as const;

async function deployFixture() {
  const [deployer, payer, recipient, attacker, secondPayer, secondRecipient] = await ethers.getSigners();

  const Token = await ethers.getContractFactory("MockTUSD");
  const token = await Token.deploy();

  const VaultPay = await ethers.getContractFactory("VaultPay");
  const vault = await VaultPay.deploy(await token.getAddress());

  await token.ownerMint(payer.address, parse("1000"));
  await token.connect(payer).approve(await vault.getAddress(), parse("1000"));
  await token.ownerMint(secondPayer.address, parse("1000"));
  await token.connect(secondPayer).approve(await vault.getAddress(), parse("1000"));

  return { deployer, payer, recipient, attacker, secondPayer, secondRecipient, token, vault };
}

async function futureDeadline(seconds = 3600) {
  return BigInt(await time.latest()) + BigInt(seconds);
}

describe("VaultPay", function () {
  it("creates a payment and escrows tUSD", async function () {
    const { payer, recipient, token, vault } = await deployFixture();
    const deadline = await futureDeadline();

    await expect(vault.connect(payer).createPayment(recipient.address, parse("25"), deadline, ZERO_HASH))
      .to.emit(vault, "PaymentCreated")
      .withArgs(1, payer.address, recipient.address, parse("25"), deadline, ZERO_HASH);

    expect(await token.balanceOf(await vault.getAddress())).to.equal(parse("25"));

    const payment = await vault.getPayment(1);
    expect(payment.payer).to.equal(payer.address);
    expect(payment.recipient).to.equal(recipient.address);
    expect(payment.amount).to.equal(parse("25"));
    expect(payment.status).to.equal(Status.Created);
  });

  it("lets the recipient claim an active payment", async function () {
    const { payer, recipient, token, vault } = await deployFixture();
    const deadline = await futureDeadline();

    await vault.connect(payer).createPayment(recipient.address, parse("10"), deadline, ZERO_HASH);

    await expect(vault.connect(recipient).claimPayment(1))
      .to.emit(vault, "PaymentClaimed")
      .withArgs(1, recipient.address, parse("10"));

    expect(await token.balanceOf(recipient.address)).to.equal(parse("10"));
    expect(await token.balanceOf(await vault.getAddress())).to.equal(0);
    const payment = await vault.getPayment(1);
    expect(payment.status).to.equal(Status.Claimed);
  });

  it("blocks claims from non-recipients", async function () {
    const { payer, recipient, attacker, vault } = await deployFixture();
    const deadline = await futureDeadline();

    await vault.connect(payer).createPayment(recipient.address, parse("10"), deadline, ZERO_HASH);

    await expect(vault.connect(attacker).claimPayment(1)).to.be.revertedWithCustomError(vault, "NotRecipient");
  });

  it("rejects claim for a non-existing payment", async function () {
    const { recipient, vault } = await deployFixture();

    await expect(vault.connect(recipient).claimPayment(99)).to.be.revertedWithCustomError(vault, "PaymentNotFound");
  });

  it("rejects claim after the deadline", async function () {
    const { payer, recipient, vault } = await deployFixture();
    const deadline = await futureDeadline(60);

    await vault.connect(payer).createPayment(recipient.address, parse("10"), deadline, ZERO_HASH);
    await time.increaseTo(deadline + 1n);

    await expect(vault.connect(recipient).claimPayment(1)).to.be.revertedWithCustomError(vault, "PaymentExpired");
  });

  it("lets payer cancel only after deadline", async function () {
    const { payer, recipient, token, vault } = await deployFixture();
    const amount = parse("40");
    const deadline = await futureDeadline(100);
    const payerBefore = await token.balanceOf(payer.address);

    await vault.connect(payer).createPayment(recipient.address, amount, deadline, ZERO_HASH);

    await expect(vault.connect(payer).cancelPayment(1)).to.be.revertedWithCustomError(vault, "PaymentNotExpired");

    await time.increaseTo(deadline + 1n);

    await expect(vault.connect(payer).cancelPayment(1))
      .to.emit(vault, "PaymentCancelled")
      .withArgs(1, payer.address, amount);

    expect(await token.balanceOf(payer.address)).to.equal(payerBefore);
    expect(await token.balanceOf(await vault.getAddress())).to.equal(0);
    const payment = await vault.getPayment(1);
    expect(payment.status).to.equal(Status.Cancelled);
  });

  it("rejects cancel for a non-existing payment", async function () {
    const { payer, vault } = await deployFixture();

    await expect(vault.connect(payer).cancelPayment(99)).to.be.revertedWithCustomError(vault, "PaymentNotFound");
  });

  it("rejects cancel from a non-payer", async function () {
    const { payer, recipient, attacker, vault } = await deployFixture();
    const deadline = await futureDeadline(60);

    await vault.connect(payer).createPayment(recipient.address, parse("10"), deadline, ZERO_HASH);
    await time.increaseTo(deadline + 1n);

    await expect(vault.connect(attacker).cancelPayment(1)).to.be.revertedWithCustomError(vault, "NotPayer");
  });

  it("prevents double claim or cancel", async function () {
    const { payer, recipient, vault } = await deployFixture();
    const deadline = await futureDeadline();

    await vault.connect(payer).createPayment(recipient.address, parse("10"), deadline, ZERO_HASH);
    await vault.connect(recipient).claimPayment(1);

    await expect(vault.connect(recipient).claimPayment(1)).to.be.revertedWithCustomError(vault, "PaymentNotActive");
    await expect(vault.connect(payer).cancelPayment(1)).to.be.revertedWithCustomError(vault, "PaymentNotActive");
  });

  it("rejects invalid payment creation inputs", async function () {
    const { payer, recipient, vault } = await deployFixture();
    const deadline = await futureDeadline();

    await expect(vault.connect(payer).createPayment(ethers.ZeroAddress, parse("1"), deadline, ZERO_HASH))
      .to.be.revertedWithCustomError(vault, "ZeroAddress");

    await expect(vault.connect(payer).createPayment(recipient.address, 0, deadline, ZERO_HASH))
      .to.be.revertedWithCustomError(vault, "ZeroAmount");

    await expect(vault.connect(payer).createPayment(recipient.address, parse("1"), 1, ZERO_HASH))
      .to.be.revertedWithCustomError(vault, "InvalidDeadline");
  });

  it("rejects zero token address in the constructor", async function () {
    const VaultPay = await ethers.getContractFactory("VaultPay");

    await expect(VaultPay.deploy(ethers.ZeroAddress)).to.be.revertedWithCustomError(VaultPay, "ZeroAddress");
  });

  it("preserves memoHash correctly", async function () {
    const { payer, recipient, vault } = await deployFixture();
    const deadline = await futureDeadline();
    const memoHash = ethers.id("invoice-2026-05");

    await vault.connect(payer).createPayment(recipient.address, parse("15"), deadline, memoHash);

    const payment = await vault.getPayment(1);
    expect(payment.memoHash).to.equal(memoHash);
  });

  it("increments payment IDs across multiple payments", async function () {
    const { payer, recipient, secondRecipient, vault } = await deployFixture();
    const firstDeadline = await futureDeadline();
    const secondDeadline = firstDeadline + 600n;

    await expect(vault.connect(payer).createPayment(recipient.address, parse("1"), firstDeadline, ZERO_HASH))
      .to.emit(vault, "PaymentCreated")
      .withArgs(1, payer.address, recipient.address, parse("1"), firstDeadline, ZERO_HASH);

    await expect(vault.connect(payer).createPayment(secondRecipient.address, parse("2"), secondDeadline, ZERO_HASH))
      .to.emit(vault, "PaymentCreated")
      .withArgs(2, payer.address, secondRecipient.address, parse("2"), secondDeadline, ZERO_HASH);

    expect(await vault.nextPaymentId()).to.equal(3);
  });

  it("supports multiple independent payments", async function () {
    const { payer, recipient, secondPayer, secondRecipient, vault } = await deployFixture();
    const claimDeadline = await futureDeadline(300);
    const cancelDeadline = claimDeadline + 300n;

    await vault.connect(payer).createPayment(recipient.address, parse("5"), claimDeadline, ethers.id("claim"));
    await vault.connect(secondPayer).createPayment(secondRecipient.address, parse("7"), cancelDeadline, ethers.id("cancel"));

    await vault.connect(recipient).claimPayment(1);
    await time.increaseTo(cancelDeadline + 1n);
    await vault.connect(secondPayer).cancelPayment(2);

    const claimed = await vault.getPayment(1);
    const cancelled = await vault.getPayment(2);
    expect(claimed.status).to.equal(Status.Claimed);
    expect(cancelled.status).to.equal(Status.Cancelled);
    expect(claimed.payer).to.equal(payer.address);
    expect(cancelled.payer).to.equal(secondPayer.address);
  });

  it("does not change payment details after claim or cancel except status", async function () {
    const { payer, recipient, secondRecipient, vault } = await deployFixture();
    const claimDeadline = await futureDeadline(300);
    const cancelDeadline = claimDeadline + 300n;

    await vault.connect(payer).createPayment(recipient.address, parse("8"), claimDeadline, ethers.id("claim-invariant"));
    await vault.connect(payer).createPayment(secondRecipient.address, parse("9"), cancelDeadline, ethers.id("cancel-invariant"));

    const beforeClaim = await vault.getPayment(1);
    await vault.connect(recipient).claimPayment(1);
    const afterClaim = await vault.getPayment(1);

    expect(afterClaim.payer).to.equal(beforeClaim.payer);
    expect(afterClaim.recipient).to.equal(beforeClaim.recipient);
    expect(afterClaim.amount).to.equal(beforeClaim.amount);
    expect(afterClaim.createdAt).to.equal(beforeClaim.createdAt);
    expect(afterClaim.deadline).to.equal(beforeClaim.deadline);
    expect(afterClaim.memoHash).to.equal(beforeClaim.memoHash);
    expect(afterClaim.status).to.equal(Status.Claimed);

    const beforeCancel = await vault.getPayment(2);
    await time.increaseTo(cancelDeadline + 1n);
    await vault.connect(payer).cancelPayment(2);
    const afterCancel = await vault.getPayment(2);

    expect(afterCancel.payer).to.equal(beforeCancel.payer);
    expect(afterCancel.recipient).to.equal(beforeCancel.recipient);
    expect(afterCancel.amount).to.equal(beforeCancel.amount);
    expect(afterCancel.createdAt).to.equal(beforeCancel.createdAt);
    expect(afterCancel.deadline).to.equal(beforeCancel.deadline);
    expect(afterCancel.memoHash).to.equal(beforeCancel.memoHash);
    expect(afterCancel.status).to.equal(Status.Cancelled);
  });

  it("tracks escrow accounting across claim and cancel", async function () {
    const { payer, recipient, secondRecipient, token, vault } = await deployFixture();
    const claimAmount = parse("11");
    const cancelAmount = parse("13");
    const claimDeadline = await futureDeadline(300);
    const cancelDeadline = claimDeadline + 300n;

    await vault.connect(payer).createPayment(recipient.address, claimAmount, claimDeadline, ZERO_HASH);
    await vault.connect(payer).createPayment(secondRecipient.address, cancelAmount, cancelDeadline, ZERO_HASH);

    const vaultAddress = await vault.getAddress();
    expect(await token.balanceOf(vaultAddress)).to.equal(claimAmount + cancelAmount);

    await vault.connect(recipient).claimPayment(1);
    expect(await token.balanceOf(vaultAddress)).to.equal(cancelAmount);

    await time.increaseTo(cancelDeadline + 1n);
    await vault.connect(payer).cancelPayment(2);
    expect(await token.balanceOf(vaultAddress)).to.equal(0);
  });
});
