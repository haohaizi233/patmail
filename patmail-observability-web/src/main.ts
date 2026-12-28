import { createApp } from 'vue'
import './styles/tokens.css'
import './styles/typography.css'
import './styles/layout.css'
import './styles/components.css'
import './styles/charts.css'
import App from './App.vue'
import { router } from './app/routes'

createApp(App).use(router).mount('#app')
