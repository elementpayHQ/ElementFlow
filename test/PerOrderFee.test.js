const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-network-helpers");
const { anyValue } = require("@nomicfoundation/hardhat-chai-matchers/withArgs");

const {
  OrderType,
  OrderStatus,
  ROLES,
  MAX_BPS,
  ONE_HOUR,
  PARTNER_PROVIDER_ID,
  deployStack,
  createOrder,
  approve,
  intentKeyFor,
  usdc,
} = require("./helpers");

/**
 * Per-order fee (`createOrderWithFee` / `createOrderWithProviderAndFee`).
 *
 * Trust model under test: only ORDER_CREATOR_ROLE may name a fee; every other create
 * path snapshots the global `feeBps`. Fees are bounded by MAX_FEE_BPS (5% of 100_000).
 */
describe("Per-order fee", function () {
  const GLOBAL_FEE = 1_000; // 1%
  const MAX_FEE_BPS = 5_000; // 5%
  const INTERNAL = ethers.ZeroHash;

  const feeFixture = () => deployStack({ feeBps: GLOBAL_FEE });
  const zeroFeeFixture = () => deployStack({ feeBps: 0 });

  const feeOf = (amount, bps) => (amount * BigInt(bps)) / MAX_BPS;

  const FEE_ORDER_ID_TAG = ethers.id("ElementFlow.OrderManager.feeOrderId.v1");

  /**
   * Independent JS re-derivation of `computeOrderIdWithFee` — this is the recipe the
   * backend must use (web3.py: `keccak(abi.encode([...same types...], [...]))`).
   */
  async function feeOrderIdJs(ctx, requester, amount, orderType, intentKey) {
    const { chainId } = await ethers.provider.getNetwork();
    return ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ["uint256", "address", "address", "uint256", "address", "uint8", "bytes32", "bytes32"],
        [chainId, await ctx.manager.getAddress(), requester, amount, await ctx.token.getAddress(), orderType, intentKey, FEE_ORDER_ID_TAG]
      )
    );
  }

  /** Creates an order through one of the `*WithFee` entrypoints and returns its id. */
  async function createWithFee(ctx, overrides = {}) {
    const {
      signer = ctx.aggregator,
      requester = ctx.user,
      refundAddress = ethers.ZeroAddress,
      amount = usdc(1000),
      orderType = OrderType.OffRamp,
      messageHash = `fee-order-${Math.random()}`,
      providerId = null, // null => createOrderWithFee (default route)
      intentKey = null,
      feeBps,
    } = overrides;

    const tokenAddress = await ctx.token.getAddress();
    const payer = requester.address ?? requester;
    const refund = typeof refundAddress === "string" ? refundAddress : refundAddress.address;
    const key = intentKey ?? intentKeyFor(messageHash);
    const orderId = await feeOrderIdJs(ctx, payer, amount, orderType, key);

    const tx =
      providerId === null
        ? await ctx.manager
            .connect(signer)
            .createOrderWithFee(payer, refund, amount, tokenAddress, orderType, messageHash, feeBps)
        : await ctx.manager
            .connect(signer)
            .createOrderWithProviderAndFee(
              payer,
              refund,
              amount,
              tokenAddress,
              orderType,
              messageHash,
              providerId,
              key,
              feeBps
            );
    return { orderId, tx, amount, messageHash, intentKey: key };
  }

  async function fundFloat(ctx, amount = usdc(20_000)) {
    const tokenAddress = await ctx.token.getAddress();
    await ctx.token.mint(ctx.admin.address, amount);
    await ctx.token.connect(ctx.admin).approve(await ctx.manager.getAddress(), amount);
    await ctx.manager.connect(ctx.admin).depositLiquidity(tokenAddress, amount);
  }

  describe("default fallback", function () {
    it("legacy createOrder snapshots the global fee and emits OrderFeeSnapshot(custom=false)", async function () {
      const ctx = await loadFixture(feeFixture);
      const amount = usdc(1000);
      await approve(ctx, ctx.user, amount);
      const { orderId, tx } = await createOrder(ctx, { amount });

      expect((await ctx.manager.getOrderRecord(orderId)).feeBps).to.equal(GLOBAL_FEE);
      await expect(tx)
        .to.emit(ctx.manager, "OrderFeeSnapshot")
        .withArgs(orderId, GLOBAL_FEE, feeOf(amount, GLOBAL_FEE), false);
    });

    it("createOrderWithProvider also falls back to the global fee", async function () {
      const ctx = await loadFixture(feeFixture);
      const amount = usdc(1000);
      await approve(ctx, ctx.user, amount);
      const { orderId, tx } = await createOrder(ctx, { amount, providerId: INTERNAL, intentKey: ethers.id("k1") });

      expect((await ctx.manager.getOrderRecord(orderId)).feeBps).to.equal(GLOBAL_FEE);
      await expect(tx)
        .to.emit(ctx.manager, "OrderFeeSnapshot")
        .withArgs(orderId, GLOBAL_FEE, feeOf(amount, GLOBAL_FEE), false);
    });

    it("a self-service user create always pays the global fee", async function () {
      const ctx = await loadFixture(feeFixture);
      const amount = usdc(1000);
      await approve(ctx, ctx.user, amount);
      const { orderId } = await createOrder(ctx, { amount, signer: ctx.user });
      expect((await ctx.manager.getOrderRecord(orderId)).feeBps).to.equal(GLOBAL_FEE);

      await ctx.manager.connect(ctx.aggregator).settleOrder(orderId);
      expect(await ctx.token.balanceOf(ctx.feeRecipient.address)).to.equal(feeOf(amount, GLOBAL_FEE));
    });
  });

  describe("custom fee", function () {
    it("stores the per-order fee and settles an off-ramp with it (createOrderWithProviderAndFee)", async function () {
      const ctx = await loadFixture(feeFixture);
      const amount = usdc(1000);
      const bps = 2_500; // 2.5%
      await approve(ctx, ctx.user, amount);
      const { orderId, tx, messageHash } = await createWithFee(ctx, {
        amount,
        providerId: INTERNAL,
        intentKey: ethers.id("intent-a"),
        feeBps: bps,
      });

      const fee = feeOf(amount, bps);
      expect((await ctx.manager.getOrderRecord(orderId)).feeBps).to.equal(bps);
      await expect(tx).to.emit(ctx.manager, "OrderFeeSnapshot").withArgs(orderId, bps, fee, true);
      await expect(tx)
        .to.emit(ctx.manager, "OrderCreated")
        .withArgs(orderId, await ctx.token.getAddress(), ctx.user.address, amount, messageHash, 0, OrderType.OffRamp);

      const settle = ctx.manager.connect(ctx.aggregator).settleOrder(orderId);
      await expect(settle)
        .to.emit(ctx.manager, "OrderSettled")
        .withArgs(orderId, await ctx.token.getAddress(), ctx.user.address, amount - fee, fee, INTERNAL);
      await expect(settle)
        .to.emit(ctx.manager, "OrderFeeCharged")
        .withArgs(orderId, ctx.feeRecipient.address, bps, fee);

      expect(await ctx.token.balanceOf(ctx.treasury.address)).to.equal(amount - fee);
      expect(await ctx.token.balanceOf(ctx.feeRecipient.address)).to.equal(fee);
      expect(await ctx.manager.escrowedBalance(await ctx.token.getAddress())).to.equal(0);
    });

    it("createOrderWithFee routes via the default provider; id comes from computeOrderIdWithFee, not computeOrderId", async function () {
      const ctx = await loadFixture(feeFixture);
      await fundFloat(ctx);
      const amount = usdc(1000);
      const bps = 300; // 0.3% — cheaper than global
      const messageHash = "onramp-custom";
      const { orderId } = await createWithFee(ctx, { amount, orderType: OrderType.OnRamp, messageHash, feeBps: bps });

      const tokenAddress = await ctx.token.getAddress();
      expect(orderId).to.equal(
        await ctx.manager.computeOrderIdWithFee(
          ctx.user.address,
          amount,
          tokenAddress,
          OrderType.OnRamp,
          intentKeyFor(messageHash)
        )
      );
      expect(orderId).to.not.equal(
        await ctx.manager.computeOrderId(ctx.user.address, amount, tokenAddress, OrderType.OnRamp, intentKeyFor(messageHash))
      );
      const rec = await ctx.manager.getOrderRecord(orderId);
      expect(rec.providerId).to.equal(await ctx.manager.defaultProviderId());
      expect(rec.feeBps).to.equal(bps);

      const before = await ctx.token.balanceOf(ctx.user.address);
      await ctx.manager.connect(ctx.aggregator).settleOrder(orderId);
      const fee = feeOf(amount, bps);
      expect(await ctx.token.balanceOf(ctx.user.address)).to.equal(before + amount - fee);
      expect(await ctx.token.balanceOf(ctx.feeRecipient.address)).to.equal(fee);
      expect(await ctx.manager.reservedLiquidity(await ctx.token.getAddress())).to.equal(0);
    });

    it("passes the per-order fee to a provider adapter on create and settle", async function () {
      const ctx = await loadFixture(feeFixture);
      const amount = usdc(1000);
      const bps = 4_000;
      const fee = feeOf(amount, bps);
      const { orderId } = await createWithFee(ctx, {
        amount,
        orderType: OrderType.OnRamp,
        providerId: PARTNER_PROVIDER_ID,
        intentKey: ethers.id("partner-intent"),
        feeBps: bps,
      });

      // The adapter's create hook must see the per-order split, not the global fee's.
      expect(await ctx.partner.onOrderCreatedCalls()).to.equal(1);
      expect(await ctx.partner.lastOrderId()).to.equal(orderId);
      expect(await ctx.partner.lastCreatedFeeAmount()).to.equal(fee);
      expect(await ctx.partner.lastCreatedNetAmount()).to.equal(amount - fee);

      const before = await ctx.token.balanceOf(ctx.user.address);
      await ctx.manager.connect(ctx.aggregator).settleOrder(orderId);
      expect(await ctx.token.balanceOf(ctx.user.address)).to.equal(before + amount - fee);
      expect(await ctx.token.balanceOf(ctx.feeRecipient.address)).to.equal(fee);
    });

    it("is immune to later global fee changes (snapshot)", async function () {
      const ctx = await loadFixture(feeFixture);
      const amount = usdc(1000);
      const bps = 700;
      await approve(ctx, ctx.user, amount);
      const { orderId } = await createWithFee(ctx, { amount, feeBps: bps });

      await ctx.manager.connect(ctx.admin).setFeeBps(MAX_FEE_BPS);
      await ctx.manager.connect(ctx.aggregator).settleOrder(orderId);
      expect(await ctx.token.balanceOf(ctx.feeRecipient.address)).to.equal(feeOf(amount, bps));
    });

    it("does not change the global fee", async function () {
      const ctx = await loadFixture(feeFixture);
      await approve(ctx, ctx.user, usdc(1000));
      await createWithFee(ctx, { feeBps: 42 });
      expect(await ctx.manager.feeBps()).to.equal(GLOBAL_FEE);
    });

  });

  describe("order id space (front-running)", function () {
    it("computeOrderIdWithFee matches the stored/emitted id and the JS re-derivation", async function () {
      const ctx = await loadFixture(feeFixture);
      const amount = usdc(1000);
      await approve(ctx, ctx.user, amount);
      const key = ethers.id("helper-intent");
      const { orderId, tx } = await createWithFee(ctx, { amount, providerId: INTERNAL, intentKey: key, feeBps: 1_234 });

      const helper = await ctx.manager.computeOrderIdWithFee(
        ctx.user.address,
        amount,
        await ctx.token.getAddress(),
        OrderType.OffRamp,
        key
      );
      expect(helper).to.equal(orderId);
      expect(await ctx.manager.FEE_ORDER_ID_TAG()).to.equal(FEE_ORDER_ID_TAG);
      expect((await ctx.manager.getOrderRecord(orderId)).status).to.equal(OrderStatus.Pending);
      await expect(tx).to.emit(ctx.manager, "OrderFeeSnapshot").withArgs(helper, 1_234, feeOf(amount, 1_234), true);
      await expect(tx).to.emit(ctx.manager, "OrderCreated").withArgs(helper, await ctx.token.getAddress(), ctx.user.address, amount, anyValue, 0, OrderType.OffRamp);
    });

    it("a user self-creating the same intent first (createOrder) neither blocks nor re-prices the creator's fee order", async function () {
      const ctx = await loadFixture(feeFixture);
      const amount = usdc(1000);
      await approve(ctx, ctx.user, amount * 2n);
      const messageHash = "front-run-me";

      // Front-run: user submits the identical create themselves at the global fee.
      const self = await createOrder(ctx, { amount, messageHash, signer: ctx.user });
      // Backend's priced create still lands, under a different id.
      const priced = await createWithFee(ctx, { amount, messageHash, feeBps: 200 });

      expect(priced.orderId).to.not.equal(self.orderId);
      expect((await ctx.manager.getOrderRecord(self.orderId)).feeBps).to.equal(GLOBAL_FEE);
      expect((await ctx.manager.getOrderRecord(priced.orderId)).feeBps).to.equal(200);
      expect((await ctx.manager.getOrderRecord(priced.orderId)).status).to.equal(OrderStatus.Pending);
    });

    it("a self-create via createOrderWithProvider cannot squat the fee order id with any chosen intentKey", async function () {
      const ctx = await loadFixture(feeFixture);
      const amount = usdc(1000);
      await approve(ctx, ctx.user, amount * 3n);
      const key = ethers.id("squat");
      const target = await feeOrderIdJs(ctx, ctx.user.address, amount, OrderType.OffRamp, key);

      // The obvious "derived intent" a squatter would try, plus the raw key.
      const derivedKey = ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(["bytes32", "uint16", "bytes32"], [key, 200, FEE_ORDER_ID_TAG])
      );
      for (const k of [key, derivedKey]) {
        const squat = await createOrder(ctx, { amount, signer: ctx.user, providerId: INTERNAL, intentKey: k });
        expect(squat.orderId).to.not.equal(target);
      }

      const priced = await createWithFee(ctx, { amount, providerId: INTERNAL, intentKey: key, feeBps: 200 });
      expect(priced.orderId).to.equal(target);
      expect((await ctx.manager.getOrderRecord(target)).feeBps).to.equal(200);
    });

    it("re-creating the same priced intent with the same fee reverts OrderAlreadyExists", async function () {
      const ctx = await loadFixture(feeFixture);
      const amount = usdc(1000);
      await approve(ctx, ctx.user, amount * 2n);
      const first = await createWithFee(ctx, { amount, messageHash: "dup", feeBps: 500 });
      await expect(createWithFee(ctx, { amount, messageHash: "dup", feeBps: 500 }))
        .to.be.revertedWithCustomError(ctx.manager, "OrderAlreadyExists")
        .withArgs(first.orderId);

      const key = ethers.id("dup-provider");
      const second = await createWithFee(ctx, { amount, providerId: INTERNAL, intentKey: key, feeBps: 500 });
      await expect(createWithFee(ctx, { amount, providerId: INTERNAL, intentKey: key, feeBps: 500 }))
        .to.be.revertedWithCustomError(ctx.manager, "OrderAlreadyExists")
        .withArgs(second.orderId);
    });

    it("a retry of the same intent at a re-quoted fee reverts OrderAlreadyExists and keeps the first fee", async function () {
      const ctx = await loadFixture(feeFixture);
      const tokenAddress = await ctx.token.getAddress();
      const amount = usdc(1000);
      await approve(ctx, ctx.user, amount * 4n);

      // createOrderWithFee (messageHash-derived intent), OffRamp escrow.
      const first = await createWithFee(ctx, { amount, messageHash: "requote", feeBps: 500 });
      await expect(createWithFee(ctx, { amount, messageHash: "requote", feeBps: 1_500 }))
        .to.be.revertedWithCustomError(ctx.manager, "OrderAlreadyExists")
        .withArgs(first.orderId);
      expect((await ctx.manager.getOrderRecord(first.orderId)).feeBps).to.equal(500);
      // Escrowed once, not twice.
      expect(await ctx.manager.escrowedBalance(tokenAddress)).to.equal(amount);

      // createOrderWithProviderAndFee (explicit intent).
      const key = ethers.id("requote-provider");
      const second = await createWithFee(ctx, { amount, providerId: INTERNAL, intentKey: key, feeBps: 0 });
      await expect(createWithFee(ctx, { amount, providerId: INTERNAL, intentKey: key, feeBps: MAX_FEE_BPS }))
        .to.be.revertedWithCustomError(ctx.manager, "OrderAlreadyExists")
        .withArgs(second.orderId);
      expect((await ctx.manager.getOrderRecord(second.orderId)).feeBps).to.equal(0);
      expect(await ctx.manager.escrowedBalance(tokenAddress)).to.equal(amount * 2n);
    });

    it("a retried internal on-ramp at a new fee does not reserve float twice", async function () {
      const ctx = await loadFixture(feeFixture);
      await fundFloat(ctx);
      const tokenAddress = await ctx.token.getAddress();
      const amount = usdc(1000);
      const first = await createWithFee(ctx, { amount, orderType: OrderType.OnRamp, messageHash: "onramp-retry", feeBps: 100 });
      await expect(
        createWithFee(ctx, { amount, orderType: OrderType.OnRamp, messageHash: "onramp-retry", feeBps: 900 })
      ).to.be.revertedWithCustomError(ctx.manager, "OrderAlreadyExists");
      expect(await ctx.manager.reservedLiquidity(tokenAddress)).to.equal(amount);
      expect((await ctx.manager.getOrderRecord(first.orderId)).feeBps).to.equal(100);
    });

    it("a deliberate reprice uses a new intent", async function () {
      const ctx = await loadFixture(feeFixture);
      const amount = usdc(1000);
      await approve(ctx, ctx.user, amount * 2n);
      const a = await createWithFee(ctx, { amount, messageHash: "quote-v1", feeBps: 500 });
      const b = await createWithFee(ctx, { amount, messageHash: "quote-v2", feeBps: 300 });
      expect(a.orderId).to.not.equal(b.orderId);
      expect((await ctx.manager.getOrderRecord(b.orderId)).feeBps).to.equal(300);
    });

    it("priced and legacy ids for the same intent differ", async function () {
      const ctx = await loadFixture(feeFixture);
      const tokenAddress = await ctx.token.getAddress();
      const key = intentKeyFor("same");
      expect(
        await ctx.manager.computeOrderIdWithFee(ctx.user.address, usdc(1), tokenAddress, OrderType.OffRamp, key)
      ).to.not.equal(await ctx.manager.computeOrderId(ctx.user.address, usdc(1), tokenAddress, OrderType.OffRamp, key));
    });

    it("respects pause", async function () {
      const ctx = await loadFixture(feeFixture);
      await ctx.manager.connect(ctx.admin).pause();
      await approve(ctx, ctx.user, usdc(1000));
      await expect(createWithFee(ctx, { feeBps: 100 })).to.be.revertedWithCustomError(
        ctx.manager,
        "EnforcedPause"
      );
    });
  });

  describe("zero fee", function () {
    it("a custom zero fee overrides a non-zero global fee and moves nothing to the fee recipient", async function () {
      const ctx = await loadFixture(feeFixture);
      const amount = usdc(1000);
      await approve(ctx, ctx.user, amount);
      const { orderId, tx } = await createWithFee(ctx, { amount, feeBps: 0 });
      await expect(tx).to.emit(ctx.manager, "OrderFeeSnapshot").withArgs(orderId, 0, 0, true);

      const settle = ctx.manager.connect(ctx.aggregator).settleOrder(orderId);
      await expect(settle).to.emit(ctx.manager, "OrderFeeCharged").withArgs(orderId, ctx.feeRecipient.address, 0, 0);
      expect(await ctx.token.balanceOf(ctx.treasury.address)).to.equal(amount);
      expect(await ctx.token.balanceOf(ctx.feeRecipient.address)).to.equal(0);
    });

    it("a global zero fee still falls back to zero on legacy creates", async function () {
      const ctx = await loadFixture(zeroFeeFixture);
      const amount = usdc(10);
      await approve(ctx, ctx.user, amount);
      const { orderId, tx } = await createOrder(ctx, { amount });
      await expect(tx).to.emit(ctx.manager, "OrderFeeSnapshot").withArgs(orderId, 0, 0, false);
    });
  });

  describe("cap enforcement", function () {
    it("accepts exactly MAX_FEE_BPS", async function () {
      const ctx = await loadFixture(feeFixture);
      const amount = usdc(1000);
      await approve(ctx, ctx.user, amount);
      const { orderId } = await createWithFee(ctx, { amount, feeBps: MAX_FEE_BPS });
      await ctx.manager.connect(ctx.aggregator).settleOrder(orderId);
      expect(await ctx.token.balanceOf(ctx.feeRecipient.address)).to.equal(amount / 20n); // 5%
    });

    it("rejects MAX_FEE_BPS + 1 on both entrypoints", async function () {
      const ctx = await loadFixture(feeFixture);
      await approve(ctx, ctx.user, usdc(1000));
      await expect(createWithFee(ctx, { feeBps: MAX_FEE_BPS + 1 }))
        .to.be.revertedWithCustomError(ctx.manager, "FeeTooHigh")
        .withArgs(MAX_FEE_BPS + 1, MAX_FEE_BPS);
      await expect(
        createWithFee(ctx, { providerId: INTERNAL, intentKey: ethers.id("x"), feeBps: 65_535 })
      )
        .to.be.revertedWithCustomError(ctx.manager, "FeeTooHigh")
        .withArgs(65_535, MAX_FEE_BPS);
    });

    it("keeps the existing MAX_BPS / MAX_FEE_BPS constants", async function () {
      const ctx = await loadFixture(feeFixture);
      expect(await ctx.manager.MAX_BPS()).to.equal(100_000);
      expect(await ctx.manager.MAX_FEE_BPS()).to.equal(MAX_FEE_BPS);
    });
  });

  describe("authorization", function () {
    it("rejects a user self-creating with a custom fee (requester == msg.sender)", async function () {
      const ctx = await loadFixture(feeFixture);
      await approve(ctx, ctx.user, usdc(1000));
      await expect(createWithFee(ctx, { signer: ctx.user, feeBps: 0 }))
        .to.be.revertedWithCustomError(ctx.manager, "AccessControlUnauthorizedAccount")
        .withArgs(ctx.user.address, ROLES.ORDER_CREATOR);
      await expect(
        createWithFee(ctx, { signer: ctx.user, providerId: INTERNAL, intentKey: ethers.id("y"), feeBps: 0 })
      )
        .to.be.revertedWithCustomError(ctx.manager, "AccessControlUnauthorizedAccount")
        .withArgs(ctx.user.address, ROLES.ORDER_CREATOR);
    });

    it("rejects an outsider and the AGGREGATOR_ROLE alone", async function () {
      const ctx = await loadFixture(feeFixture);
      await expect(createWithFee(ctx, { signer: ctx.outsider, feeBps: 0 }))
        .to.be.revertedWithCustomError(ctx.manager, "AccessControlUnauthorizedAccount")
        .withArgs(ctx.outsider.address, ROLES.ORDER_CREATOR);

      // A settler-only key cannot price orders.
      await ctx.manager.connect(ctx.admin).grantRole(ROLES.AGGREGATOR, ctx.outsider.address);
      await expect(createWithFee(ctx, { signer: ctx.outsider, feeBps: 0 }))
        .to.be.revertedWithCustomError(ctx.manager, "AccessControlUnauthorizedAccount")
        .withArgs(ctx.outsider.address, ROLES.ORDER_CREATOR);
    });

    it("stops working once ORDER_CREATOR_ROLE is revoked", async function () {
      const ctx = await loadFixture(feeFixture);
      await ctx.manager.connect(ctx.admin).revokeRole(ROLES.ORDER_CREATOR, ctx.aggregator.address);
      await approve(ctx, ctx.user, usdc(1000));
      await expect(createWithFee(ctx, { feeBps: 0 })).to.be.revertedWithCustomError(
        ctx.manager,
        "AccessControlUnauthorizedAccount"
      );
    });

    it("checks the role before the cap", async function () {
      const ctx = await loadFixture(feeFixture);
      await expect(createWithFee(ctx, { signer: ctx.user, feeBps: MAX_FEE_BPS + 1 })).to.be.revertedWithCustomError(
        ctx.manager,
        "AccessControlUnauthorizedAccount"
      );
    });
  });

  describe("settlement math and rounding", function () {
    const cases = [
      // [amount (base units), bps]
      [1n, MAX_FEE_BPS], // fee rounds down to 0
      [19n, MAX_FEE_BPS], // 0.95 -> 0
      [20n, MAX_FEE_BPS], // exactly 1
      [33n, 3_333], // 1.09989 -> 1
      [99_999n, 1], // 0.99999 -> 0
      [100_000n, 1], // exactly 1
      [123_456_789n, 2_718], // 3_355_555.52... -> 3_355_555
      [usdc(1_000_000), 4_999],
    ];

    for (const [amount, bps] of cases) {
      it(`amount=${amount} bps=${bps}: fee floors and net + fee == amount`, async function () {
        const ctx = await loadFixture(feeFixture);
        await ctx.token.mint(ctx.user.address, amount);
        await approve(ctx, ctx.user, amount);
        const { orderId } = await createWithFee(ctx, { amount, feeBps: bps });

        const fee = feeOf(amount, bps);
        const settle = ctx.manager.connect(ctx.aggregator).settleOrder(orderId);
        await expect(settle)
          .to.emit(ctx.manager, "OrderSettled")
          .withArgs(orderId, await ctx.token.getAddress(), ctx.user.address, amount - fee, fee, INTERNAL);

        const treasuryGot = await ctx.token.balanceOf(ctx.treasury.address);
        const feeGot = await ctx.token.balanceOf(ctx.feeRecipient.address);
        expect(feeGot).to.equal(fee);
        expect(treasuryGot + feeGot).to.equal(amount);
        expect(await ctx.token.balanceOf(await ctx.manager.getAddress())).to.equal(0);
      });
    }

    it("orders with different fees settle independently in one batch", async function () {
      const ctx = await loadFixture(feeFixture);
      const amount = usdc(1000);
      await approve(ctx, ctx.user, amount * 3n);
      const a = await createWithFee(ctx, { amount, feeBps: 0 });
      const b = await createWithFee(ctx, { amount, feeBps: 2_000 });
      const c = await createOrder(ctx, { amount }); // global

      for (const o of [a, b, c]) await ctx.manager.connect(ctx.aggregator).settleOrder(o.orderId);
      const expectedFees = feeOf(amount, 0) + feeOf(amount, 2_000) + feeOf(amount, GLOBAL_FEE);
      expect(await ctx.token.balanceOf(ctx.feeRecipient.address)).to.equal(expectedFees);
      expect(await ctx.token.balanceOf(ctx.treasury.address)).to.equal(amount * 3n - expectedFees);
    });
  });

  describe("refunds are unaffected", function () {
    it("aggregator refund returns the full amount and charges no fee", async function () {
      const ctx = await loadFixture(feeFixture);
      const amount = usdc(1000);
      await approve(ctx, ctx.user, amount);
      const before = await ctx.token.balanceOf(ctx.user.address);
      const { orderId } = await createWithFee(ctx, { amount, feeBps: MAX_FEE_BPS });

      const refund = ctx.manager.connect(ctx.aggregator).refundOrder(orderId);
      await expect(refund)
        .to.emit(ctx.manager, "OrderRefunded")
        .withArgs(orderId, await ctx.token.getAddress(), ctx.user.address, amount);
      await expect(refund).to.not.emit(ctx.manager, "OrderFeeCharged");

      expect(await ctx.token.balanceOf(ctx.user.address)).to.equal(before);
      expect(await ctx.token.balanceOf(ctx.feeRecipient.address)).to.equal(0);
      expect((await ctx.manager.getOrderRecord(orderId)).status).to.equal(OrderStatus.Refunded);
    });

    it("expiry refund pays the create-time refundAddress in full", async function () {
      const ctx = await loadFixture(feeFixture);
      const amount = usdc(1000);
      await approve(ctx, ctx.user, amount);
      const { orderId } = await createWithFee(ctx, {
        amount,
        refundAddress: ctx.otherUser,
        feeBps: 3_000,
      });
      const before = await ctx.token.balanceOf(ctx.otherUser.address);

      await time.increase(ONE_HOUR + 1);
      await ctx.manager.connect(ctx.outsider).refundExpiredOrder(orderId);
      expect(await ctx.token.balanceOf(ctx.otherUser.address)).to.equal(before + amount);
      expect(await ctx.token.balanceOf(ctx.feeRecipient.address)).to.equal(0);
    });

    it("on-ramp refund releases the full reservation", async function () {
      const ctx = await loadFixture(feeFixture);
      await fundFloat(ctx);
      const amount = usdc(1000);
      const tokenAddress = await ctx.token.getAddress();
      const { orderId } = await createWithFee(ctx, { amount, orderType: OrderType.OnRamp, feeBps: 2_000 });
      expect(await ctx.manager.reservedLiquidity(tokenAddress)).to.equal(amount);
      await ctx.manager.connect(ctx.aggregator).refundOrder(orderId);
      expect(await ctx.manager.reservedLiquidity(tokenAddress)).to.equal(0);
      expect(await ctx.manager.availableLiquidity(tokenAddress)).to.equal(usdc(20_000));
    });
  });
});
