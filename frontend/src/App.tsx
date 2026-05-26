import { useMemo, useState } from "react";
import {
  useAccount,
  useChainId,
  useConnect,
  useDisconnect,
  usePublicClient,
  useReadContract,
  useWriteContract
} from "wagmi";
import {
  formatUnits,
  getAddress,
  isAddress,
  keccak256,
  parseUnits,
  stringToBytes,
  zeroAddress,
  zeroHash,
  type Address
} from "viem";
import { tokenAbi, vaultPayAbi } from "./abis";
import { LOCAL_CHAIN_ID, TOKEN_ADDRESS, TOKEN_SYMBOL, VAULTPAY_ADDRESS } from "./config";

const TX_GAS_LIMIT = 500_000n;
const ZERO_CONFIG_ADDRESS = "0x0000000000000000000000000000000000000000";

const PaymentStatus = {
  None: 0,
  Created: 1,
  Claimed: 2,
  Cancelled: 3
} as const;

const statusLabels = ["None", "Created", "Claimed", "Cancelled"] as const;

type TxPhase = "idle" | "wallet" | "pending" | "success" | "error" | "rejected";

type TxStatus = {
  phase: TxPhase;
  message: string;
  hash?: `0x${string}`;
};

function isConfigured(address: string) {
  return address !== ZERO_CONFIG_ADDRESS;
}

function parseRecipientAddress(input: string): Address | null {
  const trimmed = input.trim();
  if (!isAddress(trimmed, { strict: false })) return null;

  try {
    return getAddress(trimmed);
  } catch {
    return null;
  }
}

function parsePositiveAmount(input: string): bigint | null {
  try {
    const parsed = parseUnits(input.trim() || "0", 18);
    return parsed > 0n ? parsed : null;
  } catch {
    return null;
  }
}

function parsePaymentId(input: string): bigint | null {
  try {
    const parsed = BigInt(input.trim());
    return parsed > 0n ? parsed : null;
  } catch {
    return null;
  }
}

function formatTokenAmount(value?: bigint) {
  return value === undefined ? "Not loaded" : `${formatUnits(value, 18)} ${TOKEN_SYMBOL}`;
}

function formatTimestamp(value?: bigint) {
  if (!value || value === 0n) return "Not set";
  return new Date(Number(value) * 1000).toLocaleString();
}

function shortAddress(value?: string) {
  if (!value || value === zeroAddress) return "Not set";
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

function statusLabel(status: number) {
  return statusLabels[status] ?? "Unknown";
}

function classifyError(error: unknown): Pick<TxStatus, "phase" | "message"> {
  const raw = error instanceof Error ? error.message : String(error);
  const message = raw.split("\n")[0] || raw;

  if (/user rejected|user denied|rejected request|denied transaction/i.test(raw)) {
    return { phase: "rejected", message: "Transaction rejected in wallet." };
  }

  return { phase: "error", message };
}

export default function App() {
  const { address, isConnected } = useAccount();
  const chainId = useChainId();
  const publicClient = usePublicClient();
  const { connectors, connect, error: connectError, isPending: isConnecting } = useConnect();
  const { disconnect } = useDisconnect();
  const { writeContractAsync, isPending: isWritePending } = useWriteContract();

  const [recipient, setRecipient] = useState("");
  const [amount, setAmount] = useState("10");
  const [expiryMinutes, setExpiryMinutes] = useState("30");
  const [memo, setMemo] = useState("");
  const [paymentIdInput, setPaymentIdInput] = useState("1");
  const [lookupPaymentId, setLookupPaymentId] = useState<bigint | null>(null);
  const [txStatus, setTxStatus] = useState<TxStatus>({
    phase: "idle",
    message: "No transaction submitted."
  });

  const configured = isConfigured(TOKEN_ADDRESS) && isConfigured(VAULTPAY_ADDRESS);
  const onWrongNetwork = isConnected && chainId !== LOCAL_CHAIN_ID;
  const readyForWrites = configured && isConnected && !onWrongNetwork;
  const isTxBusy = isWritePending || txStatus.phase === "wallet" || txStatus.phase === "pending";

  const amountInBaseUnits = useMemo(() => parsePositiveAmount(amount), [amount]);
  const parsedRecipient = useMemo(() => parseRecipientAddress(recipient), [recipient]);
  const recipientIsZero = parsedRecipient === zeroAddress;
  const inputPaymentId = useMemo(() => parsePaymentId(paymentIdInput), [paymentIdInput]);

  const expiryInMinutes = Number(expiryMinutes);
  const deadlineIsValid = Number.isFinite(expiryInMinutes) && expiryInMinutes > 0;
  const deadlinePreview = deadlineIsValid
    ? new Date(Date.now() + expiryInMinutes * 60_000).toLocaleString()
    : "Invalid deadline";

  const { data: balance, refetch: refetchBalance } = useReadContract({
    address: TOKEN_ADDRESS,
    abi: tokenAbi,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    query: { enabled: Boolean(address && configured) }
  });

  const { data: allowance, refetch: refetchAllowance } = useReadContract({
    address: TOKEN_ADDRESS,
    abi: tokenAbi,
    functionName: "allowance",
    args: address ? [address, VAULTPAY_ADDRESS] : undefined,
    query: { enabled: Boolean(address && configured) }
  });

  const { data: nextPaymentId, refetch: refetchNextPaymentId } = useReadContract({
    address: VAULTPAY_ADDRESS,
    abi: vaultPayAbi,
    functionName: "nextPaymentId",
    query: { enabled: configured }
  });

  const {
    data: payment,
    error: paymentError,
    isFetching: isPaymentFetching,
    refetch: refetchPayment
  } = useReadContract({
    address: VAULTPAY_ADDRESS,
    abi: vaultPayAbi,
    functionName: "getPayment",
    args: lookupPaymentId !== null ? [lookupPaymentId] : undefined,
    query: { enabled: Boolean(configured && lookupPaymentId !== null) }
  });

  const paymentStatus = payment ? Number(payment.status) : PaymentStatus.None;
  const paymentExists = Boolean(payment && paymentStatus !== PaymentStatus.None);
  const allowanceTooLow =
    amountInBaseUnits !== null && allowance !== undefined && allowance < amountInBaseUnits;
  const balanceTooLow = amountInBaseUnits !== null && balance !== undefined && balance < amountInBaseUnits;

  const createValidation = !readyForWrites
    ? "Connect a wallet on Hardhat Local."
    : !parsedRecipient
      ? "Enter a valid recipient address."
      : recipientIsZero
        ? "Recipient cannot be the zero address."
        : amountInBaseUnits === null
          ? "Enter an amount greater than zero."
          : !deadlineIsValid
            ? "Enter a future deadline."
            : allowanceTooLow
              ? "Approve at least this amount first."
              : balanceTooLow
                ? "Wallet balance is below the payment amount."
                : "Ready to create.";

  async function refreshReads() {
    const reads: Array<Promise<unknown>> = [refetchBalance(), refetchAllowance(), refetchNextPaymentId()];
    if (lookupPaymentId !== null) reads.push(refetchPayment());
    await Promise.allSettled(reads);
  }

  async function runTransaction(
    label: string,
    fn: () => Promise<`0x${string}`>,
    onSuccess?: () => void | Promise<void>
  ) {
    if (!publicClient) {
      setTxStatus({ phase: "error", message: "No public client available for the current network." });
      return;
    }

    let submittedHash: `0x${string}` | undefined;

    try {
      setTxStatus({ phase: "wallet", message: `${label}: confirm in wallet.` });
      const hash = await fn();
      submittedHash = hash;
      setTxStatus({ phase: "pending", message: `${label}: submitted. Waiting for confirmation.`, hash });

      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") {
        setTxStatus({ phase: "error", message: `${label}: transaction reverted.`, hash });
        await refreshReads();
        return;
      }

      await onSuccess?.();
      await refreshReads();
      setTxStatus({ phase: "success", message: `${label}: confirmed.`, hash });
    } catch (error) {
      const classified = classifyError(error);
      setTxStatus({ ...classified, hash: submittedHash });
    }
  }

  async function faucet() {
    if (!readyForWrites) {
      setTxStatus({ phase: "error", message: "Connect a wallet on Hardhat Local before using the faucet." });
      return;
    }

    await runTransaction("Faucet", () =>
      writeContractAsync({
        address: TOKEN_ADDRESS,
        abi: tokenAbi,
        functionName: "faucet",
        gas: TX_GAS_LIMIT
      })
    );
  }

  async function approve() {
    if (amountInBaseUnits === null) {
      setTxStatus({ phase: "error", message: "Enter an approval amount greater than zero." });
      return;
    }

    await runTransaction("Approve", () =>
      writeContractAsync({
        address: TOKEN_ADDRESS,
        abi: tokenAbi,
        functionName: "approve",
        args: [VAULTPAY_ADDRESS, amountInBaseUnits],
        gas: TX_GAS_LIMIT
      })
    );
  }

  async function createPayment() {
    if (!parsedRecipient || recipientIsZero || amountInBaseUnits === null || !deadlineIsValid) {
      setTxStatus({ phase: "error", message: createValidation });
      return;
    }

    if (allowanceTooLow || balanceTooLow) {
      setTxStatus({ phase: "error", message: createValidation });
      return;
    }

    const expectedPaymentId = nextPaymentId ?? null;
    const deadline = BigInt(Math.floor(Date.now() / 1000) + Math.floor(expiryInMinutes * 60));
    const memoHash = memo.trim() ? keccak256(stringToBytes(memo.trim())) : zeroHash;

    await runTransaction(
      "Create payment",
      () =>
        writeContractAsync({
          address: VAULTPAY_ADDRESS,
          abi: vaultPayAbi,
          functionName: "createPayment",
          args: [parsedRecipient, amountInBaseUnits, deadline, memoHash],
          gas: TX_GAS_LIMIT
        }),
      () => {
        if (expectedPaymentId !== null) {
          setPaymentIdInput(expectedPaymentId.toString());
          setLookupPaymentId(expectedPaymentId);
        }
      }
    );
  }

  async function loadPayment() {
    if (inputPaymentId === null) {
      setTxStatus({ phase: "error", message: "Enter a payment ID greater than zero." });
      return;
    }

    setLookupPaymentId(inputPaymentId);
  }

  async function claimPayment() {
    if (inputPaymentId === null) {
      setTxStatus({ phase: "error", message: "Enter a payment ID greater than zero." });
      return;
    }

    await runTransaction(
      "Claim payment",
      () =>
        writeContractAsync({
          address: VAULTPAY_ADDRESS,
          abi: vaultPayAbi,
          functionName: "claimPayment",
          args: [inputPaymentId],
          gas: TX_GAS_LIMIT
        }),
      () => setLookupPaymentId(inputPaymentId)
    );
  }

  async function cancelPayment() {
    if (inputPaymentId === null) {
      setTxStatus({ phase: "error", message: "Enter a payment ID greater than zero." });
      return;
    }

    await runTransaction(
      "Cancel payment",
      () =>
        writeContractAsync({
          address: VAULTPAY_ADDRESS,
          abi: vaultPayAbi,
          functionName: "cancelPayment",
          args: [inputPaymentId],
          gas: TX_GAS_LIMIT
        }),
      () => setLookupPaymentId(inputPaymentId)
    );
  }

  return (
    <main className="page-shell">
      <header className="app-header">
        <div>
          <p className="eyebrow">ERC20 escrow payments</p>
          <h1>VaultPay</h1>
        </div>
        <div className="header-meta">
          <span className={`network-pill ${onWrongNetwork ? "network-pill--warn" : ""}`}>
            {chainId === LOCAL_CHAIN_ID ? "Hardhat Local" : `Chain ${chainId}`}
          </span>
          {isConnected && <span className="account-chip" title={address}>{shortAddress(address)}</span>}
        </div>
      </header>

      {!configured && (
        <section className="alert alert--warning" role="alert">
          Contract addresses are not configured in frontend/src/config.ts.
        </section>
      )}

      {onWrongNetwork && (
        <section className="alert alert--warning" role="alert">
          Switch MetaMask to chain ID {LOCAL_CHAIN_ID}.
        </section>
      )}

      <section className="panel wallet-panel" aria-labelledby="wallet-heading">
        <div className="panel__header">
          <div>
            <p className="section-kicker">Wallet</p>
            <h2 id="wallet-heading">Account and balances</h2>
          </div>
          {isConnected ? (
            <button type="button" className="btn btn--ghost" onClick={() => disconnect()}>
              Disconnect
            </button>
          ) : (
            <div className="button-row">
              {connectors.map((connector) => (
                <button
                  key={connector.uid}
                  type="button"
                  className="btn btn--primary"
                  disabled={isConnecting}
                  onClick={() => connect({ connector })}
                >
                  Connect {connector.name}
                </button>
              ))}
            </div>
          )}
        </div>

        {connectError && <p className="form-note form-note--error">{connectError.message}</p>}

        <div className="metrics-grid">
          <div className="metric">
            <span>Connected address</span>
            <strong title={address}>{isConnected ? shortAddress(address) : "Not connected"}</strong>
          </div>
          <div className="metric">
            <span>tUSD balance</span>
            <strong>{formatTokenAmount(balance)}</strong>
          </div>
          <div className="metric">
            <span>VaultPay allowance</span>
            <strong>{formatTokenAmount(allowance)}</strong>
          </div>
          <div className="metric">
            <span>Next payment ID</span>
            <strong>{nextPaymentId?.toString() ?? "Not loaded"}</strong>
          </div>
        </div>

        <div className="button-row">
          <button
            type="button"
            className="btn btn--secondary"
            disabled={!readyForWrites || isTxBusy}
            onClick={faucet}
          >
            Faucet
          </button>
          <button
            type="button"
            className="btn btn--ghost"
            disabled={!configured}
            onClick={refreshReads}
          >
            Refresh
          </button>
        </div>
      </section>

      <section className="panel" aria-labelledby="create-heading">
        <div className="panel__header">
          <div>
            <p className="section-kicker">Create</p>
            <h2 id="create-heading">Escrow payment</h2>
          </div>
          <span className={`readiness ${createValidation === "Ready to create." ? "readiness--ok" : ""}`}>
            {createValidation}
          </span>
        </div>

        <div className="form-grid form-grid--create">
          <label className="field field--wide">
            <span>Recipient address</span>
            <input
              value={recipient}
              onChange={(event) => setRecipient(event.target.value)}
              placeholder="0x..."
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <label className="field">
            <span>Amount ({TOKEN_SYMBOL})</span>
            <input
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
              inputMode="decimal"
            />
          </label>
          <label className="field">
            <span>Deadline (minutes)</span>
            <input
              type="number"
              min={1}
              value={expiryMinutes}
              onChange={(event) => setExpiryMinutes(event.target.value)}
            />
          </label>
          <label className="field">
            <span>Memo</span>
            <input value={memo} onChange={(event) => setMemo(event.target.value)} placeholder="Optional" />
          </label>
        </div>

        <div className="form-footer">
          <span>Deadline preview: {deadlinePreview}</span>
          <div className="button-row">
            <button
              type="button"
              className="btn btn--secondary"
              disabled={!readyForWrites || amountInBaseUnits === null || isTxBusy}
              onClick={approve}
            >
              Approve
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={
                !readyForWrites ||
                !parsedRecipient ||
                recipientIsZero ||
                amountInBaseUnits === null ||
                !deadlineIsValid ||
                allowanceTooLow ||
                balanceTooLow ||
                isTxBusy
              }
              onClick={createPayment}
            >
              Create payment
            </button>
          </div>
        </div>
      </section>

      <div className="split-grid">
        <section className="panel" aria-labelledby="lookup-heading">
          <div className="panel__header">
            <div>
              <p className="section-kicker">Lookup</p>
              <h2 id="lookup-heading">Payment details</h2>
            </div>
          </div>

          <div className="lookup-row">
            <label className="field">
              <span>Payment ID</span>
              <input
                type="number"
                min={1}
                value={paymentIdInput}
                onChange={(event) => setPaymentIdInput(event.target.value)}
              />
            </label>
            <button
              type="button"
              className="btn btn--secondary"
              disabled={!configured || inputPaymentId === null}
              onClick={loadPayment}
            >
              Get payment
            </button>
          </div>

          {paymentError && <p className="form-note form-note--error">{paymentError.message}</p>}
          {isPaymentFetching && <p className="form-note">Loading payment...</p>}

          <dl className="details-grid">
            <div>
              <dt>Status</dt>
              <dd className={`status-badge status-badge--${statusLabel(paymentStatus).toLowerCase()}`}>
                {lookupPaymentId === null ? "Not loaded" : paymentExists ? statusLabel(paymentStatus) : "None"}
              </dd>
            </div>
            <div>
              <dt>Amount</dt>
              <dd>{paymentExists && payment ? formatTokenAmount(payment.amount) : "Not set"}</dd>
            </div>
            <div>
              <dt>Payer</dt>
              <dd title={payment?.payer}>{paymentExists && payment ? shortAddress(payment.payer) : "Not set"}</dd>
            </div>
            <div>
              <dt>Recipient</dt>
              <dd title={payment?.recipient}>
                {paymentExists && payment ? shortAddress(payment.recipient) : "Not set"}
              </dd>
            </div>
            <div>
              <dt>Created</dt>
              <dd>{paymentExists && payment ? formatTimestamp(payment.createdAt) : "Not set"}</dd>
            </div>
            <div>
              <dt>Deadline</dt>
              <dd>{paymentExists && payment ? formatTimestamp(payment.deadline) : "Not set"}</dd>
            </div>
            <div className="details-grid__wide">
              <dt>Memo hash</dt>
              <dd className="mono">
                {paymentExists && payment && payment.memoHash !== zeroHash ? payment.memoHash : "None"}
              </dd>
            </div>
          </dl>
        </section>

        <section className="panel" aria-labelledby="actions-heading">
          <div className="panel__header">
            <div>
              <p className="section-kicker">Actions</p>
              <h2 id="actions-heading">Claim or cancel</h2>
            </div>
            {lookupPaymentId !== null && <span className="id-chip">Loaded ID {lookupPaymentId.toString()}</span>}
          </div>

          <div className="action-stack">
            <button
              type="button"
              className="btn btn--primary btn--full"
              disabled={!readyForWrites || inputPaymentId === null || isTxBusy}
              onClick={claimPayment}
            >
              Claim payment
            </button>
            <button
              type="button"
              className="btn btn--danger btn--full"
              disabled={!readyForWrites || inputPaymentId === null || isTxBusy}
              onClick={cancelPayment}
            >
              Cancel expired payment
            </button>
          </div>
        </section>
      </div>

      <section className={`panel tx-panel tx-panel--${txStatus.phase}`} aria-labelledby="tx-heading">
        <div className="panel__header">
          <div>
            <p className="section-kicker">Status</p>
            <h2 id="tx-heading">Transaction status</h2>
          </div>
          <span className="phase-chip">{txStatus.phase}</span>
        </div>
        <p className="tx-message" role="status">
          {txStatus.message}
        </p>
        {txStatus.hash && <p className="tx-hash">Last tx: {txStatus.hash}</p>}
      </section>
    </main>
  );
}
