# `@switch406/plugin-eliza`

Zero-dependency ElizaOS, OpenAI, and Anthropic agent plugin for [Switch406](https://switch406.com).

## ElizaOS Usage

```js
import { switch406Plugin } from '@switch406/plugin-eliza'

const character = {
  name: 'alpha-trader',
  plugins: [switch406Plugin],
}
```

## OpenAI / Anthropic Tool-Use Loop

```js
import { getOpenAiTools, executeSwitch406Tool } from '@switch406/plugin-eliza'

const tools = getOpenAiTools()
const result = await executeSwitch406Tool('token_verdict', {
  address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  chain: 'base',
})
```
