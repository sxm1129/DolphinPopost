// happy-dom has no native confirm. Keep it observable by vi.spyOn and fail on unexpected use.
if (typeof window !== 'undefined' && typeof window.confirm !== 'function') {
  window.confirm = () => {
    throw new Error('The workbench must request confirmation through ConfirmDialog.');
  };
}
