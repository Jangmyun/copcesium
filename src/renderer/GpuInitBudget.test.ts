/*
 * Copyright 2026 copcesium contributors. All Rights Reserved.
 * Author 2026 추인규 (Jangmyun)
 *
 * Licensed under the MIT License.
 * See the LICENSE file in the project root for details.
 * SPDX-License-Identifier: MIT
 */

import { describe, expect, it, vi } from 'vitest';
import { GpuInitBudget } from './GpuInitBudget';

describe('GpuInitBudget', () => {
  it('grants up to the limit per frame, one of them to a hidden pre-upload', () => {
    const budget = new GpuInitBudget(2);
    expect(budget.tryAcquire(1, true)).toBe(true);
    expect(budget.tryAcquire(1, true)).toBe(false);
    expect(budget.tryAcquire(1, false)).toBe(true);
    expect(budget.tryAcquire(1, false)).toBe(false);
    expect(budget.tryAcquire(2, false)).toBe(true);
  });

  // Under requestRenderMode the turned-away nodes used to wait until the
  // camera moved, since only the arrival had asked for a frame.
  it('asks for another frame whenever it turns a primitive away', () => {
    const onDeferred = vi.fn();
    const budget = new GpuInitBudget(1, onDeferred);
    budget.tryAcquire(1, false);
    expect(onDeferred).not.toHaveBeenCalled();
    budget.tryAcquire(1, false);
    expect(onDeferred).toHaveBeenCalledTimes(1);
  });

  it('asks for another frame when a second hidden pre-upload is turned away under the limit', () => {
    const onDeferred = vi.fn();
    const budget = new GpuInitBudget(3, onDeferred);
    expect(budget.tryAcquire(1, true)).toBe(true);
    expect(budget.tryAcquire(1, true)).toBe(false);
    expect(onDeferred).toHaveBeenCalledTimes(1);
  });
});
