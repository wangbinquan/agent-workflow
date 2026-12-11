if (process.argv.includes('--version')) {
  console.log('1.17.5')
} else {
  await import('./mock-opencode')
}

export {}
