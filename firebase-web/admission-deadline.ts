const ADMISSION_WAIT_MS = 12000;

export async function withAdmissionDeadline<T>(request: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('入場情報の確認に時間がかかっています。少し待ってから再確認してください。')), ADMISSION_WAIT_MS);
  });
  try {
    return await Promise.race([request, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
