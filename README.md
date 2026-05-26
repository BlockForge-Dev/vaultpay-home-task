# VaultPay

## Overview

VaultPay is a local-only ERC20 escrow payment dApp. A payer approves and locks virtual `tUSD` into `VaultPay` for a recipient, with a deadline and memo hash. The recipient can claim while the payment is active. If the deadline passes unclaimed, only the payer can cancel and recover the escrowed funds.

Every payment has an ID, payer, recipient, amount, creation timestamp, deadline, status, and `memoHash`.

## Features

- Local `tUSD` faucet for test balances.
- ERC20 approval flow for VaultPay spending.
- Escrow payment creation with recipient, amount, deadline, and memo hash.
- Recipient-only claim.
- Payer-only cancellation after expiry.
- Payment lookup with decoded status.
- Transaction status for wallet confirmation, pending receipt, success, rejection, and failure.

## Architecture

- `contracts/MockTUSD.sol`: local mock ERC20 with faucet and owner minting for tests.
- `contracts/VaultPay.sol`: escrow contract that owns payment lifecycle and token custody.
- `scripts/deploy.ts`: deploys `MockTUSD` and `VaultPay`, prints addresses, and writes `deployments/<network>.json`.
- `test/VaultPay.test.ts`: Hardhat test suite for lifecycle, access control, deadlines, invariants, and accounting.
- `frontend/`: Vite, React, TypeScript, wagmi, viem, and React Query UI for the full local flow.

## Smart Contract Design

Payments move through four states:

- `None`: no payment exists for the ID.
- `Created`: funds are escrowed and the recipient can claim.
- `Claimed`: recipient received the funds.
- `Cancelled`: payer recovered funds after expiry.

Design choices:

- `SafeERC20` is used for token movement so non-standard ERC20 return behavior is handled safely.
- `ReentrancyGuard` protects write functions that move tokens.
- Custom errors keep revert reasons explicit and cheaper than revert strings.
- Status is updated before outgoing token transfers.
- `memoHash` stores an off-chain reference without putting raw memo text on-chain.
- Claims are allowed only while `block.timestamp <= deadline`; after that, cancellation is the payer's path.

## Testing

The test suite covers:

- Payment creation, event emission, and escrow balance.
- Recipient claim and payer cancellation.
- Invalid creation inputs.
- Non-recipient claim rejection.
- Non-payer cancellation rejection.
- Missing payment claim and cancellation rejection.
- Expired claim rejection.
- Double claim/cancel prevention.
- Memo hash persistence.
- Sequential payment IDs.
- Multiple independent payments.
- State invariants after claim and cancel.
- Contract balance accounting after claim and cancel.
- Zero token address constructor rejection.

Run:

```bash
npm install
npm run compile
npm run test
npm run smoke:local
```

## Setup

From the repo root:

```bash
npm install
npm run compile
npm run test
```

Run the local stack in three terminals:

| Terminal | Command | Purpose |
| --- | --- | --- |
| 1 | `npm run node` | Hardhat JSON-RPC on port `8545` |
| 2 | `npm run deploy:local` | Deploy `MockTUSD` and `VaultPay` |
| 3 | `cd frontend && npm install && npm run dev` | Vite UI on port `5173` |

After deployment, copy the printed addresses into `frontend/src/config.ts`:

```ts
export const TOKEN_ADDRESS = "0x..." as Address;
export const VAULTPAY_ADDRESS = "0x..." as Address;
```

The deploy script also writes the addresses to `deployments/localhost.json`.

With the local node still running after deployment, run a contract-level integration smoke test:

```bash
npm run smoke:local
```

## Frontend Usage

1. Add a MetaMask custom network with RPC `http://127.0.0.1:8545` and chain ID `31337`.
2. Import a Hardhat test account private key from the `npm run node` output.
3. Open `http://127.0.0.1:5173/`.
4. Connect the wallet.
5. Use Faucet to mint local `tUSD`.
6. Enter an amount and approve VaultPay.
7. Create a payment to another Hardhat account.
8. Load the payment ID in the lookup panel.
9. Switch to the recipient account to claim before expiry.
10. Create another short-deadline payment and cancel it from the payer account after expiry.

## Security Notes

- This project is local-only and uses a mock token. Do not use it with real assets.
- Funds are escrowed in the contract and released only through explicit state transitions.
- Write functions are `nonReentrant`.
- Outgoing transfers follow checks-effects-interactions.
- Access control is enforced by payer and recipient checks.
- Deadline behavior is tested.
- Custom errors make failure paths precise for contracts and UI.

## Assumptions

- Payment IDs are sequential and start at `1`.
- A payment can be claimed through its deadline.
- A payment can be cancelled only after its deadline.
- The frontend is manually configured with local deployment addresses.
- The memo is hashed client-side and only the hash is stored on-chain.

## Known Limitations

- No production deployment configuration.
- No indexer or backend persistence.
- No relayer or gas abstraction.
- No mainnet token support.
- The frontend reads one payment by ID at a time.
- Wallet SDK chunks are large in the production build because injected wallet connectors are bundled.

## Screenshot

![VaultPay UI](./screenshot.png)
