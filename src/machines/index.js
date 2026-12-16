// アーキテクチャの登録。新しい計算モデルはここに追加するだけで UI に現れます。
import turing from './turing.js';
import automaton from './automaton.js';
import lambda from './lambda.js';
import cpu from './cpu.js';
import stack from './stack.js';
import subleq from './subleq.js';
import logic from './logic.js';
import cellular from './cellular.js';
import quantum from './quantum.js';
import brainfuck from './brainfuck.js';
import custom from './custom.js';

export const machines = [turing, automaton, lambda, cpu, stack, subleq, logic, cellular, quantum, brainfuck, custom];
export const byId = new Map(machines.map((m) => [m.id, m]));
