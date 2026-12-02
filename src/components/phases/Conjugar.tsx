import React, { useState, useRef, useCallback, useEffect } from 'react';
import { GameState, PHASES } from '../../types';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/Card';
import { Input } from '../ui/Input';
import { motion } from 'motion/react';
import { Button } from '../ui/Button';
import { ArrowDown, X } from 'lucide-react';
import { useGame } from '../../contexts/GameContext';
import { useGameGlobal } from '../../hooks/useRealtime';
import { PhaseHeader } from './PhaseHeader';
import { reportClientError } from '../../lib/clientLogger';

const SOLUTION_SYNC_DEBOUNCE_MS = 350;

interface Props {
  state: GameState;
  updateState: (updates: Partial<GameState>) => void;
}

export function Conjugar({ state, updateState }: Props) {
  const { saveSolution, gameId } = useGame();
  const [selectionError, setSelectionError] = useState('');
  const [solutionSyncStatus, setSolutionSyncStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [solutionSyncError, setSolutionSyncError] = useState('');
  const { globalState } = useGameGlobal(gameId);
  const isLocked = Boolean(
    globalState?.currentPhase && PHASES.indexOf(globalState.currentPhase) > PHASES.indexOf('Conjugar'),
  );
  const selectedSolution = state.selectedSolution ?? '';
  const activeTeam = state.team;
  const canSyncSolution = Boolean(
    gameId
    && activeTeam
    && !isLocked
    && (!globalState?.currentPhase || globalState.currentPhase === 'Conjugar'),
  );
  const transitionState = globalState?.transition?.state ?? '';

  // Refs for solution inputs to enable Enter→next focus
  const solutionRefs = useRef<(HTMLInputElement | null)[]>([]);
  const selectionErrorTimerRef = useRef<number | null>(null);
  const saveSolutionRef = useRef(saveSolution);
  const activeTeamRef = useRef(activeTeam);
  const canSyncSolutionRef = useRef(canSyncSolution);
  const hasEditedSolutionRef = useRef(false);
  const lastSavedSolutionRef = useRef<string | null>(null);
  const latestDesiredSolutionRef = useRef(selectedSolution);
  const inFlightSaveRef = useRef(false);
  const saveTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    saveSolutionRef.current = saveSolution;
    activeTeamRef.current = activeTeam;
    canSyncSolutionRef.current = canSyncSolution;
    latestDesiredSolutionRef.current = selectedSolution;
  }, [activeTeam, canSyncSolution, saveSolution, selectedSolution]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (selectionErrorTimerRef.current !== null) {
        window.clearTimeout(selectionErrorTimerRef.current);
      }
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
    };
  }, []);

  const flushSolutionSync = useCallback(async () => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (inFlightSaveRef.current || !canSyncSolutionRef.current || !activeTeamRef.current) return;
    if (!hasEditedSolutionRef.current && latestDesiredSolutionRef.current.trim() === '') return;
    if (lastSavedSolutionRef.current === latestDesiredSolutionRef.current) return;

    inFlightSaveRef.current = true;
    try {
      while (
        mountedRef.current
        && canSyncSolutionRef.current
        && activeTeamRef.current
        && lastSavedSolutionRef.current !== latestDesiredSolutionRef.current
      ) {
        const valueToSave = latestDesiredSolutionRef.current;
        const targetTeam = activeTeamRef.current;
        setSolutionSyncStatus('saving');
        setSolutionSyncError('');
        try {
          await saveSolutionRef.current(targetTeam, valueToSave);
          lastSavedSolutionRef.current = valueToSave;
          if (mountedRef.current && latestDesiredSolutionRef.current === valueToSave) {
            setSolutionSyncStatus('saved');
          }
        } catch (error) {
          reportClientError('Error syncing Conjugar selected solution', error);
          if (mountedRef.current) {
            setSolutionSyncStatus('error');
            setSolutionSyncError('No se pudo guardar la solución definitiva para la siguiente fase.');
          }
          break;
        }
      }
    } finally {
      inFlightSaveRef.current = false;
    }
  }, []);

  useEffect(() => {
    if (!canSyncSolution) return undefined;
    if (!hasEditedSolutionRef.current && selectedSolution.trim() === '') return undefined;
    if (lastSavedSolutionRef.current === selectedSolution) return undefined;

    setSolutionSyncStatus('saving');
    setSolutionSyncError('');
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      void flushSolutionSync();
    }, SOLUTION_SYNC_DEBOUNCE_MS);
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, [canSyncSolution, flushSolutionSync, selectedSolution]);

  useEffect(() => {
    if (transitionState === 'requested' && canSyncSolution) {
      void flushSolutionSync();
    }
  }, [canSyncSolution, flushSolutionSync, transitionState]);

  useEffect(() => {
    const handleOnline = () => {
      if (canSyncSolutionRef.current) void flushSolutionSync();
    };
    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, [flushSolutionSync]);
  
  const handleSolutionChange = (index: number, value: string) => {
    const newSolutions = [...state.solutions];
    newSolutions[index] = value;
    if (index === newSolutions.length - 1 && value.trim() !== '') {
      newSolutions.push('');
    }
    updateState({ solutions: newSolutions });
  };

  const handleSolutionKeyDown = useCallback((e: React.KeyboardEvent<HTMLInputElement>, index: number) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const nextIndex = index + 1;
      if (nextIndex >= state.solutions.length) {
        const newSolutions = [...state.solutions, ''];
        updateState({ solutions: newSolutions });
      }
      setTimeout(() => {
        solutionRefs.current[nextIndex]?.focus();
      }, 50);
    }
  }, [state.solutions, updateState]);

  const handleTop3Change = (index: number, value: string) => {
    const newTop3 = [...state.top3Solutions] as [string, string, string];
    newTop3[index] = value;
    updateState({ top3Solutions: newTop3 });
  };

  const selectForTop3 = (value: string) => {
    if (!value.trim()) return;
    const newTop3 = [...state.top3Solutions] as [string, string, string];
    const emptyIndex = newTop3.findIndex(p => p.trim() === '');
    if (emptyIndex !== -1) {
      newTop3[emptyIndex] = value;
      updateState({ top3Solutions: newTop3 });
    } else {
      setSelectionError('Ya has elegido 3 soluciones. Borra una para poder seleccionar otra.');
      if (selectionErrorTimerRef.current !== null) {
        window.clearTimeout(selectionErrorTimerRef.current);
      }
      selectionErrorTimerRef.current = window.setTimeout(() => setSelectionError(''), 4000);
    }
  };

  const handleVoteChange = (index: number, value: string) => {
    const num = parseInt(value, 10) || 0;
    const newVotes = [...state.solutionVotes] as [number, number, number];
    newVotes[index] = num;
    updateState({ solutionVotes: newVotes });
  };

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-12">
      
      <PhaseHeader
        phase="Conjugar"
        subtitle="Generación de soluciones abstractas para la línea elegida."
      />

      <Card className="border-l-4 border-l-kreatum-turquoise">
        <CardHeader>
          <CardTitle>Línea de Pensamiento Elegida</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-xl font-light text-kreatum-dark/90 dark:text-white/90 font-serif leading-relaxed">
            {state.selectedPerspective ? `"${state.selectedPerspective}"` : <span className="text-kreatum-gray/50 dark:text-white/70 text-base font-sans">No se ha seleccionado ninguna línea todavía. Vuelve a la fase Diluir.</span>}
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Posibles Soluciones</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {state.solutions.map((sol, idx) => (
            <div key={idx} className="group relative flex items-center gap-4">
              <span className="w-12 h-12 flex-shrink-0 flex items-center justify-center bg-black/5 dark:bg-white/5 rounded-2xl text-kreatum-gray/60 dark:text-white/80 font-mono text-sm border border-black/5 dark:border-white/5">
                {String(idx + 1).padStart(2, '0')}
              </span>
              <div className="relative flex-1">
                <Input 
                  ref={(el) => { solutionRefs.current[idx] = el; }}
                  value={sol}
                  onChange={(e) => handleSolutionChange(idx, e.target.value)}
                  onKeyDown={(e) => handleSolutionKeyDown(e, idx)}
                  placeholder="Plantea una solución..."
                  disabled={isLocked}
                  className="pr-10"
                />
                {!isLocked && sol.trim() !== '' && (
                  <button
                    onClick={() => {
                      const newSolutions = state.solutions.filter((_, i) => i !== idx);
                      if (newSolutions.length === 0) newSolutions.push('');
                      updateState({ solutions: newSolutions });
                    }}
                    className="absolute right-3 top-1/2 -translate-y-1/2 p-1 text-red-400 hover:text-red-500 transition-colors opacity-0 group-hover:opacity-100"
                    title="Eliminar solución"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>
              <Button
                variant="outline"
                className="h-12 px-4 flex-shrink-0 cursor-pointer"
                onClick={() => selectForTop3(sol)}
                disabled={!sol.trim() || isLocked}
                title="Elegir para mis 3 soluciones"
              >
                <ArrowDown className="w-4 h-4 mr-2" />
                Elegir
              </Button>
            </div>
          ))}
        </CardContent>
      </Card>

      <div className="grid lg:grid-cols-2 gap-8">
        <Card>
          <CardHeader>
            <CardTitle>Nuestras 3 Soluciones</CardTitle>
          </CardHeader>
          <CardContent className="space-y-6">
            {selectionError && (
              <div className="p-3 bg-red-500/10 border border-red-500/20 rounded-xl text-red-500 text-sm font-mono text-center mb-4">
                {selectionError}
              </div>
            )}
            {[0, 1, 2].map((idx) => (
              <div key={idx} className="space-y-3">
                <label className="text-[10px] uppercase tracking-[0.2em] text-kreatum-turquoise font-black">Solución {idx + 1}</label>
                <Input 
                  value={state.top3Solutions[idx]}
                  onChange={(e) => handleTop3Change(idx, e.target.value)}
                  placeholder="Copia o adapta aquí la solución..."
                  disabled={isLocked}
                />
              </div>
            ))}
          </CardContent>
        </Card>

        <Card className="bg-kreatum-turquoise/5 border-kreatum-turquoise/20">
          <CardHeader>
            <CardTitle>Votaciones y Decisión</CardTitle>
          </CardHeader>
          <CardContent className="space-y-8 flex flex-col">
            <div className="space-y-6 flex-1">
              {[0, 1, 2].map((idx) => (
                <div key={idx} className="flex items-center gap-6">
                  <div className="flex-1 truncate text-sm font-mono text-kreatum-gray/90 dark:text-white/80">
                    {state.top3Solutions[idx] || <span className="text-kreatum-gray/50 dark:text-white/60 truncate">Solución {idx + 1} vacía</span>}
                  </div>
                  <div className="w-28 shrink-0">
                    <Input 
                      type="number" 
                      inputMode="numeric"
                      min="0"
                      value={state.solutionVotes[idx] || ''}
                      onChange={(e) => handleVoteChange(idx, e.target.value)}
                      placeholder="Votos"
                      disabled={isLocked}
                      className="px-3 text-center font-bold text-kreatum-dark dark:text-white text-lg placeholder:text-kreatum-gray dark:placeholder:text-white/70"
                    />
                  </div>
                </div>
              ))}
            </div>

            <div className="pt-8 border-t border-black/10 dark:border-white/10 mt-auto">
              <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="conjugar-selected-solution"
                  className="block text-[10px] uppercase tracking-[0.2em] text-kreatum-turquoise font-black"
                >
                  Solución Definitiva (Aprobada por el Alquimista)
                </label>
                {solutionSyncStatus === 'saving' && (
                  <span className="text-xs font-semibold text-kreatum-purple" role="status">
                    Guardando solución…
                  </span>
                )}
                {solutionSyncStatus === 'saved' && selectedSolution.trim() !== '' && (
                  <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-400" role="status">
                    ✓ Guardada para Sublimar
                  </span>
                )}
              </div>
              <Input
                id="conjugar-selected-solution"
                value={selectedSolution}
                onChange={(e) => {
                  const val = e.target.value;
                  hasEditedSolutionRef.current = true;
                  updateState({ selectedSolution: val });
                }}
                placeholder="Escribe la solución a desarrollar..."
                disabled={isLocked}
                className="border-kreatum-turquoise/40 dark:border-kreatum-turquoise/50 focus:ring-kreatum-turquoise bg-kreatum-turquoise/5 dark:bg-kreatum-turquoise/10"
              />
              {solutionSyncStatus === 'error' && solutionSyncError && (
                <div className="mt-3 flex flex-col gap-2 rounded-xl border border-red-500/25 bg-red-500/10 p-3 text-xs font-semibold text-red-700 dark:text-red-300 sm:flex-row sm:items-center sm:justify-between" role="alert">
                  <span>{solutionSyncError}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 shrink-0 border-red-500/30 text-red-700 hover:bg-red-500/10 dark:text-red-300"
                    onClick={() => void flushSolutionSync()}
                  >
                    Reintentar guardado
                  </Button>
                </div>
              )}
            </div>
          </CardContent>
        </Card>
      </div>
    </motion.div>
  );
}
