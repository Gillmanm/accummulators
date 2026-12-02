'use client';

import { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { useBuy } from '@deriv/core';
import type {
  DerivWS,
  ActiveSymbol,
  Tick,
  BuyResult,
} from '@deriv/core';
import { useBaseTrading } from '@/hooks/use-base-trading';
import type { UseBaseTradingParams } from '@/hooks/use-base-trading';
import { useAccumulatorProposal } from './use-accumulator-proposal';
import type { AccumulatorProposalInfo, AccumulatorProposalParams } from './use-accumulator-proposal';
import type { AccumulatorContractInfo, GrowthRate, OpenPosition, ClosedPosition } from '../lib/types';

const CONTRACT_TYPES = ['ACCU'];

interface UseAccumulatorTradingReturn {
  ws: DerivWS | null;
  isConnected: boolean;
  isLoading: boolean;
  error: string | null;
  symbols: ActiveSymbol[];
  activeSymbol: ActiveSymbol | null;
  selectSymbol: (symbol: string) => void;
  currentTick: Tick | null;
  prices: number[];
  pipSize: number;
  growthRate: GrowthRate;
  setGrowthRate: (rate: GrowthRate) => void;
  growthRateOptions: { value: number }[];
  stake: string;
  setStake: (value: string) => void;
  takeProfit: string;
  setTakeProfit: (value: string) => void;
  proposal: AccumulatorProposalInfo | null;
  buyContract: () => Promise<void>;
  isBuying: boolean;
  buyResult: BuyResult | null;
  buyError: string | null;
  clearBuyResult: () => void;
  openPositions: OpenPosition[];
  closedPositions: ClosedPosition[];
  sellContract: (contractId: number, bidPrice: string) => Promise<void>;
  sellingId: number | null;
  sellError: string | null;
  clearSellError: () => void;
}

export type UseAccumulatorTradingParams = Pick<UseBaseTradingParams, 'ws' | 'isConnected' | 'isExhausted' | 'isAuthenticated' | 'onAuthWSFailed'>;

export function useAccumulatorTrading({ ws, isConnected, isExhausted, isAuthenticated, onAuthWSFailed }: UseAccumulatorTradingParams): UseAccumulatorTradingReturn {
  const {
    ws: tradingWs,
    isConnected: tradingIsConnected,
    isLoading,
    error,
    symbols,
    activeSymbol,
    selectSymbol,
    currentTick,
    prices,
    pipSize,
    contracts,
    openPositions,
    closedPositions,
    sellContract,
    sellingId,
    sellError,
    clearSellError,
  } = useBaseTrading({ ws, isConnected, isExhausted, isAuthenticated, onAuthWSFailed, contractTypes: CONTRACT_TYPES });

  const [growthRate, setGrowthRate] = useState<GrowthRate>(0.01);
  const [stake, setStake] = useState<string>('10');
  const [takeProfit, setTakeProfit] = useState<string>('');

  // Automatic accumulator protection: trail behind the best favourable spot
  // by 20% of the original barrier width, while retaining both hard barriers.
  // Closing is guarded per contract so a stream of ticks cannot send duplicate sells.
  const trailingByContract = useRef<Map<number, {
    entry: number;
    direction: 1 | -1 | null;
    extreme: number;
  }>>(new Map());
  const autoClosingContracts = useRef<Set<number>>(new Set());

  useEffect(() => {
    if (!tradingIsConnected || !isAuthenticated) return;

    const activeIds = new Set<number>();
    for (const position of openPositions) {
      if (position.contract_type !== 'ACCU' || position.status !== 'open') continue;
      activeIds.add(position.contract_id);

      const high = Number(position.high_barrier);
      const low = Number(position.low_barrier);
      const entry = Number(position.entry_spot);
      const latestTick = position.tick_stream?.[position.tick_stream.length - 1]?.tick;
      const current = Number(position.current_spot ?? latestTick);

      // Never guess a barrier or entry price: protection is armed only when
      // Deriv supplies both absolute barriers and a valid live spot.
      if (
        !position.is_valid_to_sell ||
        !Number.isFinite(high) ||
        !Number.isFinite(low) ||
        high <= low ||
        !Number.isFinite(entry) ||
        !Number.isFinite(current)
      ) continue;

      let state = trailingByContract.current.get(position.contract_id);
      if (!state) {
        state = { entry, direction: null, extreme: entry };
        trailingByContract.current.set(position.contract_id, state);
      }

      if (state.direction === null && current !== state.entry) {
        state.direction = current > state.entry ? 1 : -1;
        state.extreme = current;
      } else if (state.direction === 1 && current > state.extreme) {
        state.extreme = current;
      } else if (state.direction === -1 && current < state.extreme) {
        state.extreme = current;
      }

      const trailingDistance = (high - low) * 0.2;
      const trailingStop = state.direction === 1
        ? state.extreme - trailingDistance
        : state.direction === -1
          ? state.extreme + trailingDistance
          : null;
      const barrierTouched = current >= high || current <= low;
      const trailingTouched = trailingStop !== null && (
        (state.direction === 1 && current <= trailingStop) ||
        (state.direction === -1 && current >= trailingStop)
      );

      if (
        (barrierTouched || trailingTouched) &&
        !autoClosingContracts.current.has(position.contract_id)
      ) {
        autoClosingContracts.current.add(position.contract_id);
        void sellContract(position.contract_id, position.bid_price);
      }
    }

    // Release memory after Deriv removes a closed contract from the open list.
    for (const id of trailingByContract.current.keys()) {
      if (!activeIds.has(id)) {
        trailingByContract.current.delete(id);
        autoClosingContracts.current.delete(id);
      }
    }
  }, [openPositions, tradingIsConnected, isAuthenticated, sellContract]);

  // Extract growth_rate_range from the ACCU contract in contracts_for response
  const growthRateOptions = useMemo(() => {
    const accuContract = (contracts as unknown as AccumulatorContractInfo[]).find(
      (c) => c.contract_type === 'ACCU'
    );
    if (accuContract?.growth_rate_range?.length) {
      return accuContract.growth_rate_range.map((rate) => ({ value: rate }));
    }
    // Fallback defaults when contracts haven't loaded yet
    return [0.01, 0.02, 0.03, 0.04, 0.05].map((rate) => ({ value: rate }));
  }, [contracts]);

  const { buyContract: buyWithProposal, isBuying, buyResult, buyError, clearBuyResult } =
    useBuy(tradingWs, tradingIsConnected);

  const proposalParams: AccumulatorProposalParams | null = useMemo(() => {
    if (isBuying || !activeSymbol) return null;
    const stakeNum = parseFloat(stake);
    if (!stakeNum || stakeNum <= 0) return null;

    const params: AccumulatorProposalParams = {
      symbol: activeSymbol.underlying_symbol,
      amount: stakeNum,
      growthRate,
      currency: 'USD',
    };

    const tp = parseFloat(takeProfit);
    if (tp && tp > 0) {
      params.takeProfit = tp;
    }

    return params;
  }, [activeSymbol, stake, growthRate, takeProfit, isBuying]);

  const { proposal } = useAccumulatorProposal(tradingWs, tradingIsConnected, proposalParams);

  const buyContract = useCallback(async () => {
    if (proposal) await buyWithProposal(proposal);
  }, [proposal, buyWithProposal]);

  return {
    ws: tradingWs,
    isConnected: tradingIsConnected,
    isLoading,
    error,
    symbols,
    activeSymbol,
    selectSymbol,
    currentTick,
    prices,
    pipSize,
    growthRate,
    setGrowthRate,
    growthRateOptions,
    stake,
    setStake,
    takeProfit,
    setTakeProfit,
    proposal,
    buyContract,
    isBuying,
    buyResult,
    buyError,
    clearBuyResult,
    openPositions,
    closedPositions,
    sellContract,
    sellingId,
    sellError,
    clearSellError,
  };
}
