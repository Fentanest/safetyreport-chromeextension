// Node test runner reporter that emits one JSON event per line for run_tests_no_skip.mjs.
export default async function* reporter(source) {
  for await (const event of source) {
    if (!['test:pass', 'test:fail', 'test:summary', 'test:diagnostic'].includes(event.type)) continue;
    const data = event.data || {};
    yield JSON.stringify({
      type: event.type,
      name: data.name,
      file: data.file,
      nesting: data.nesting,
      detailType: data.details?.type,
      skip: data.skip === true,
      todo: data.todo === true,
      counts: data.counts,
      message: data.message,
    }) + '\n';
  }
}
