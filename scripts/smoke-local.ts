import { ethers, network } from "hardhat";
import * as fs from "fs";
import * as path from "path";

type Deployment = {
  token: string;
  vaultPay: string;
};

function readLocalDeployment(): Deployment {
  const deploymentPath = path.join(__dirname, "..", "deployments", "localhost.json");
  if (!fs.existsSync(deploymentPath)) {
    throw new Error("Missing deployments/localhost.json. Run `npm run deploy:local` first.");
  }

  return JSON.parse(fs.readFileSync(deploymentPath, "utf8")) as Deployment;
}

async function latestTimestamp() {
  const latestBlock = await ethers.provider.getBlock("latest");
  if (!latestBlock) throw new Error("Could not read latest block.");
  return BigInt(latestBlock.timestamp);
}

async function main() {
  if (network.name !== "localhost") {
    throw new Error("Run with `npm run smoke:local` against a running Hardhat localhost node.");
  }

  const deployment = readLocalDeployment();
  const [, payer, recipient] = await ethers.getSigners();
  const token = await ethers.getContractAt("MockTUSD", deployment.token);
  const vault = await ethers.getContractAt("VaultPay", deployment.vaultPay);
  const vaultAddress = await vault.getAddress();

  const claimAmount = ethers.parseEther("25");
  const cancelAmount = ethers.parseEther("15");
  const requiredBalance = claimAmount + cancelAmount;

  if ((await token.balanceOf(payer.address)) < requiredBalance) {
    await (await token.connect(payer).faucet()).wait();
  }

  await (await token.connect(payer).approve(vaultAddress, requiredBalance)).wait();

  const claimPaymentId = await vault.nextPaymentId();
  const claimDeadline = (await latestTimestamp()) + 3600n;
  await (
    await vault
      .connect(payer)
      .createPayment(recipient.address, claimAmount, claimDeadline, ethers.id("local-smoke-claim"))
  ).wait();

  await (await vault.connect(recipient).claimPayment(claimPaymentId)).wait();
  const claimed = await vault.getPayment(claimPaymentId);
  if (claimed.status !== 2n) throw new Error("Claim smoke failed: payment was not marked Claimed.");

  const cancelPaymentId = await vault.nextPaymentId();
  const cancelDeadline = (await latestTimestamp()) + 30n;
  await (
    await vault
      .connect(payer)
      .createPayment(recipient.address, cancelAmount, cancelDeadline, ethers.id("local-smoke-cancel"))
  ).wait();

  await ethers.provider.send("evm_setNextBlockTimestamp", [Number(cancelDeadline + 1n)]);
  await ethers.provider.send("evm_mine", []);
  await (await vault.connect(payer).cancelPayment(cancelPaymentId)).wait();

  const cancelled = await vault.getPayment(cancelPaymentId);
  if (cancelled.status !== 3n) throw new Error("Cancel smoke failed: payment was not marked Cancelled.");

  const vaultBalance = await token.balanceOf(vaultAddress);
  if (vaultBalance !== 0n) throw new Error(`Escrow accounting smoke failed: vault balance is ${vaultBalance}.`);

  console.log("Local smoke test passed:");
  console.log(`- payer: ${payer.address}`);
  console.log(`- recipient: ${recipient.address}`);
  console.log(`- claimed payment ID: ${claimPaymentId}`);
  console.log(`- cancelled payment ID: ${cancelPaymentId}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
