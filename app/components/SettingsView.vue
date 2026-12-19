<template>
  <!-- One part of Settings; the page /settings/<section> picks which. All parts share the loading and saving below -->
  <div v-stagger class="groups">
    <LoadError v-if="loadError" :error="loadError" :what="m.load.what.settings" :busy="busy === 'load'" @retry="retryLoad" />
    <template v-if="section === 'general'">
      <section class="group">
        <h3 class="section-title">{{ m.settings.language }}</h3>
        <div class="list" role="radiogroup" :aria-label="m.settings.language">
          <button
            v-for="o in LANGUAGES" :key="o.value" type="button" role="radio" class="list-row indent row-btn" :lang="o.value"
            :aria-checked="locale === o.value" @click="pickLocale(o.value)"
          >
            <span class="lead">
              <span class="icon-tile lang-tile">{{ o.value.toUpperCase() }}</span>
              <span class="title">{{ o.label }}</span>
            </span>
            <AppIcon v-if="locale === o.value" name="check" class="check" />
          </button>
        </div>
        <p class="foot">{{ m.settings.languageFoot }}</p>
      </section>
      <section class="group">
        <h3 class="section-title">{{ m.settings.notifications }}</h3>
        <div class="list">
          <div v-if="push.state.value === 'loading'" class="list-row"><span class="muted">{{ m.settings.checking }}</span></div>
          <div v-else-if="push.state.value === 'install'" class="list-row stack">
            <span class="title">{{ m.settings.installTitle }}</span>
            <span class="small muted">{{ m.settings.installText }}</span>
          </div>
          <div v-else-if="push.state.value === 'unsupported'" class="list-row"><span class="small muted">{{ m.settings.unsupported }}</span></div>
          <div v-else-if="push.state.value === 'denied'" class="list-row stack">
            <span class="title">{{ m.settings.blocked }}</span>
            <span class="small muted">{{ push.isIos() ? m.settings.blockedIos : m.settings.blockedWeb }}</span>
          </div>
          <div v-else-if="push.state.value === 'off'" class="list-row"><button class="plain" :disabled="push.busy.value" @click="push.enable()">{{ push.busy.value ? m.settings.turningOn : m.settings.turnOn }}</button></div>
          <template v-else>
            <label v-for="t in pushTopics" :key="t" class="list-row">
              <span class="stack-text"><span class="title">{{ m.push.topics[t].label }}</span><span class="small muted">{{ m.push.topics[t].help }}</span></span>
              <span class="switch"><input type="checkbox" :checked="push.topics.value.includes(t)" @change="push.toggleTopic(t, ($event.target as HTMLInputElement).checked)" /><span /></span>
            </label>
            <div class="list-row"><button class="plain" :disabled="push.busy.value" @click="push.test()">{{ push.busy.value ? m.settings.sending : m.settings.sendTest }}</button></div>
            <div class="list-row"><button class="plain danger" @click="push.disable()">{{ m.settings.turnOff }}</button></div>
          </template>
        </div>
        <p v-if="push.error.value" class="foot error">{{ push.error.value }}</p>
      </section>
      <section class="group">
        <h3 class="section-title">{{ m.settings.display }}</h3>
        <div class="list">
          <label class="list-row">
            <span class="title">{{ m.settings.animate }}</span>
            <span class="switch"><input type="checkbox" :checked="flow.animate.value" @change="flow.setAnimate(($event.target as HTMLInputElement).checked)" /><span /></span>
          </label>
        </div>
        <p class="foot">{{ m.settings.displayFoot }}</p>
      </section>
    </template>
    <template v-if="section === 'steering'">
      <section v-if="control && devs.length" class="group">
        <h3 class="section-title">{{ m.settings.whoSteers }}</h3>
        <div class="list" role="radiogroup" :aria-label="m.settings.whoSteers">
          <button
            v-for="o in controlOptions" :key="o" type="button" role="radio" class="list-row row-btn"
            :aria-checked="controlChoice === o" :disabled="busy === 'control' || !isOwner" @click="setControl(o)"
          >
            <span class="stack-text"><span class="title">{{ m.settings.control[o].label }}</span><span class="small muted">{{ m.settings.control[o].help }}</span></span>
            <AppIcon v-if="controlChoice === o" name="check" class="check" />
          </button>
        </div>
        <p class="foot" :class="{ error: controlMsg && !controlMsg.ok }" role="status">{{ busy === 'control' ? m.settings.switching : controlMsg?.text ?? (isOwner ? m.settings.controlFoot : m.settings.ownerOnly) }}</p>
        <SteeringConsent ref="consent" />
      </section>
      <section v-if="strategy" class="group">
        <h3 class="section-title">{{ m.settings.strategy }}</h3>
        <div class="list" @change="saveStrategySoon">
          <div class="list-row stack">
            <div class="spread"><span class="title">{{ m.settings.reserve }}</span><span class="detail">{{ pct.reserveSoc }}%</span></div>
            <input v-model.number="pct.reserveSoc" type="range" min="0" max="90" step="5" class="range" :style="{ '--p': pct.reserveSoc / 90 }" :aria-label="m.settings.reserve" />
            <span class="small muted">{{ m.settings.help.reserve }}</span>
          </div>
          <div class="list-row stack">
            <div class="spread"><span class="title">{{ m.settings.maxSoc }}</span><span class="detail">{{ pct.maxSoc }}%</span></div>
            <input v-model.number="pct.maxSoc" type="range" min="50" max="100" step="5" class="range" :style="{ '--p': (pct.maxSoc - 50) / 50 }" :aria-label="m.settings.maxSoc" />
            <span class="small muted">{{ m.settings.help.maxSoc }}</span>
          </div>
          <div class="list-row stack">
            <div class="spread"><span class="title">{{ m.settings.efficiency }}</span><span class="detail">{{ pct.roundTripEfficiency }}%</span></div>
            <input v-model.number="pct.roundTripEfficiency" type="range" min="50" max="100" class="range" :style="{ '--p': (pct.roundTripEfficiency - 50) / 50 }" :aria-label="m.settings.efficiency" />
            <span class="small muted">{{ m.settings.help.efficiency }}</span>
          </div>
          <label class="list-row">
            <span class="stack-text"><span class="title">{{ m.settings.gridCharge }}</span><span class="small muted">{{ m.settings.help.gridCharge }}</span></span>
            <span class="switch"><input v-model="strategy.gridCharge" type="checkbox" /><span /></span>
          </label>
          <label class="list-row">
            <span class="stack-text"><span class="title">{{ m.settings.minProfit }}</span><span class="small muted">{{ m.settings.help.minProfit }}</span></span>
            <span class="unit-in">€ <input v-model.number="strategy.minSpread" type="number" step="0.01" inputmode="decimal" /> /kWh</span>
          </label>
          <!-- Worked out by WattsWise unless switched to a value of your own -->
          <div class="list-row">
            <span class="stack-text">
              <span class="title">{{ m.settings.typicalLoad }}</span>
              <span class="small muted">{{ strategy.avgLoadAuto ? m.settings.help.typicalLoadAuto : m.settings.help.typicalLoad }}</span>
              <label class="auto small"><input v-model="strategy.avgLoadAuto" type="checkbox" /> {{ m.settings.auto }}</label>
            </span>
            <span class="unit-in"><input v-model.number="strategy.avgLoadW" type="number" inputmode="numeric" :disabled="strategy.avgLoadAuto" :aria-label="m.settings.typicalLoad" /> W</span>
          </div>
          <div class="list-row">
            <span class="stack-text">
              <span class="title">{{ m.settings.maxOutput }}</span>
              <span class="small muted">{{ strategy.maxOutputAuto ? m.settings.help.maxOutputAuto : m.settings.help.maxOutput }}</span>
              <label class="auto small"><input v-model="strategy.maxOutputAuto" type="checkbox" /> {{ m.settings.auto }}</label>
            </span>
            <span class="unit-in"><input v-model.number="strategy.maxOutputW" type="number" inputmode="numeric" :disabled="strategy.maxOutputAuto" :aria-label="m.settings.maxOutput" /> W</span>
          </div>
          <label class="list-row">
            <span class="stack-text"><span class="title">{{ m.settings.dailyCycle }}</span><span class="small muted">{{ m.settings.help.dailyCycle }}</span></span>
            <span class="unit-in"><input v-model.number="strategy.dailyCycleKwh" type="number" step="0.1" inputmode="decimal" /> kWh</span>
          </label>
        </div>
        <p class="foot" :class="{ error: strategyMsg && !strategyMsg.ok }" role="status">{{ strategyMsg?.text ?? m.settings.strategyFoot }}</p>
      </section>
      <section class="group">
        <template v-for="d in devs" :key="d.id">
          <h3 class="section-title">{{ d.name || m.settings.battery }}</h3>
          <div class="list" @change="saveDevice(d)">
            <label class="list-row"><span class="title">{{ m.settings.name }}</span><input v-model="d.name" /></label>
            <label class="list-row"><span class="title">{{ m.settings.capacity }}</span><span class="unit-in"><input v-model.number="d.capacityWh" type="number" inputmode="numeric" /> Wh</span></label>
            <label class="list-row"><span class="title">{{ m.settings.maxCharge }}</span><span class="unit-in"><input v-model.number="d.maxChargeW" type="number" inputmode="numeric" /> W</span></label>
            <label class="list-row"><span class="title">{{ m.settings.maxDischarge }}</span><span class="unit-in"><input v-model.number="d.maxDischargeW" type="number" inputmode="numeric" /> W</span></label>
          </div>
          <p v-if="deviceMsg?.id === d.id" class="foot" :class="{ error: deviceMsg?.ok === false }" role="status">{{ deviceMsg?.text }}</p>
        </template>
        <p v-if="!devs.length && !loadError" class="foot">{{ m.settings.noBatteries }}</p>
        <p v-else class="foot">{{ m.settings.batteriesFoot }}</p>
      </section>
    </template>
    <template v-if="section === 'solar'">
      <section class="group">
        <h3 class="section-title">{{ m.settings.solarSavings }}</h3>
        <div class="list" role="radiogroup" :aria-label="m.settings.solarAria">
          <button
            v-for="o in SOLAR_COUNTS" :key="o" type="button" role="radio" class="list-row indent row-btn"
            :aria-checked="solar.count.value === o" @click="solar.setCount(o)"
          >
            <span class="lead">
              <span class="icon-tile"><AppIcon :name="o === 'house' ? 'house' : o === 'fed_in' ? 'grid' : 'sun'" /></span>
              <span class="stack-text"><span class="title">{{ m.solarCount[o].label }}</span><span class="small muted">{{ m.solarCount[o].help }}</span></span>
            </span>
            <AppIcon v-if="solar.count.value === o" name="check" class="check" />
          </button>
        </div>
        <p class="foot">{{ m.settings.solarFoot }}</p>
        <h3 class="section-title">{{ m.location.section }}</h3>
        <SolarLocation />
      </section>
      <section v-if="strategy" class="group">
        <h3 class="section-title">{{ m.settings.feedIn }}</h3>
        <div class="list" @change="saveStrategySoon">
          <label class="list-row">
            <span class="stack-text"><span class="title">{{ m.settings.nettingUntil }}</span><span class="small muted">{{ m.settings.help.nettingUntil }}</span></span>
            <input v-model="strategy.feedIn.nettingUntil" type="date" />
          </label>
          <label class="list-row">
            <span class="stack-text"><span class="title">{{ m.settings.afterFactor }}</span><span class="small muted">{{ m.settings.help.afterFactor }}</span></span>
            <span class="unit-in">× <input v-model.number="strategy.feedIn.factor" type="number" step="0.05" inputmode="decimal" /></span>
          </label>
          <label class="list-row">
            <span class="stack-text"><span class="title">{{ m.settings.fee }}</span><span class="small muted">{{ m.settings.help.fee }}</span></span>
            <span class="unit-in">€ <input v-model.number="strategy.feedIn.feeEur" type="number" step="0.005" inputmode="decimal" /> /kWh</span>
          </label>
        </div>
        <p class="foot" :class="{ error: strategyMsg && !strategyMsg.ok }" role="status">{{ strategyMsg?.text ?? m.settings.strategyFoot }}</p>
      </section>
    </template>
    <template v-if="section === 'cars'">
      <!-- The cars, set up like the batteries; the Cars tab links here -->
      <section v-if="cars.length" id="cars" class="group">
        <template v-for="c in cars" :key="c.id">
          <h3 class="section-title">{{ c.name }}</h3>
          <div class="list" @change="saveCar(c)">
            <label class="list-row"><span class="title">{{ m.cars.name }}</span><input v-model="c.name" /></label>
            <label class="list-row">
              <span class="title">{{ m.cars.capacity }}</span>
              <span class="unit-in"><input v-model.number="c.capacityKwh" type="number" step="0.5" inputmode="decimal" /> kWh</span>
            </label>
            <label v-if="tibberCars.length" class="list-row">
              <span class="title">{{ m.cars.tibberCar }}</span>
              <select v-model="c.tibberVehicleId">
                <option :value="null">{{ m.cars.tibberNone }}</option>
                <option v-for="t in tibberCars" :key="t.id" :value="t.id">{{ t.name }}</option>
              </select>
            </label>
            <label v-if="abrpOn && isOwner" class="list-row">
              <span class="stack-text"><span class="title">{{ m.cars.abrpToken }}</span><span class="small muted">{{ m.cars.abrpTokenHelp }}</span></span>
              <input v-model="abrpTokens[c.id]" type="password" autocomplete="off" :placeholder="c.abrp?.linked ? m.cars.abrpTokenSaved : ''" />
            </label>
          </div>
          <p v-if="abrpOn && c.abrp?.linked" class="foot" :class="{ error: !!c.abrp.lastError }">
            {{ m.cars.abrpStatus(c.abrp.lastSentAt ? time(c.abrp.lastSentAt) : null, c.abrp.lastError) }}
            <button v-if="isOwner" type="button" class="plain danger small" @click="removeAbrp(c)">{{ m.cars.abrpRemove }}</button>
          </p>
          <p v-if="carMsg?.id === c.id" class="foot" :class="{ error: carMsg?.ok === false }" role="status">{{ carMsg?.text }}</p>
        </template>
        <!-- What ERE certificates earn per kWh charged: the charging plan on the Cars tab shows its cost after them -->
        <template v-if="cars.some((c) => c.tibberVehicleId)">
          <div class="list" @change="saveEre">
            <label class="list-row">
              <span class="stack-text"><span class="title">{{ m.cars.ere.label }}</span><span class="small muted">{{ m.cars.ere.help }}</span></span>
              <span class="unit-in">€ <input v-model.number="ere" type="number" step="0.01" min="0" max="1" inputmode="decimal" /> /kWh</span>
            </label>
          </div>
          <p v-if="ereMsg" class="foot" :class="{ error: !ereMsg.ok }" role="status">{{ ereMsg.text }}</p>
        </template>
        <p class="foot">{{ m.settings.carsFoot }}</p>
      </section>
    </template>
    <template v-if="section === 'connections'">
      <section class="group">
        <h3 class="section-title">{{ m.settings.connections }}</h3>
        <div class="list">
          <details v-for="i in integrations" :key="i.provider" class="conn" :open="['solaredge', 'hue', 'nest', 'sonos'].includes(i.provider) && !!results[i.provider]">
            <summary class="list-row indent">
              <div class="lead">
                <span class="icon-tile"><AppIcon :name="INFO[i.provider]!.icon" /></span>
                <span class="title">{{ m.settings.info[i.provider]!.title }}</span>
              </div>
              <span class="detail row" style="gap: 6px">
                <span class="dot" :class="i.status === 'ok' ? 'ok' : i.status === 'error' ? 'err' : ''" />
                {{ i.configured ? (m.settings.status[i.status] ?? i.status) : m.settings.status.off }}
                <AppIcon name="chevron" class="chev" />
              </span>
            </summary>
            <form class="conn-body" @submit.prevent="save(i.provider)">
              <p class="small muted">
                {{ m.settings.info[i.provider]!.help }}
                <NuxtLink v-if="GUIDE_FOR[i.provider]" :to="`/guides/${GUIDE_FOR[i.provider]}?from=/settings/connections`" class="guide-link">{{ m.guides.howTo }}</NuxtLink>
              </p>
              <p v-if="!isOwner" class="small muted">{{ m.settings.ownerOnly }}</p>
              <p v-if="i.lastError" class="error">{{ i.lastError }}</p>
              <p v-if="i.provider === 'tibber' && i.configured" class="small muted">
                {{ m.settings.pulse(!i.meta.realtime ? m.settings.pulseNone : i.pulse?.connected ? m.settings.pulseConnected : i.meta.pulseDownSince ? m.settings.pulseSilent(new Date(String(i.meta.pulseDownSince))) : m.settings.pulseConnecting) }}
              </p>
              <template v-if="i.provider === 'solaredge'">
                <p class="small muted">{{ m.settings.redirectUri }} <code class="copy">{{ i.redirectUri }}</code></p>
                <p v-if="i.configured" class="small muted">
                  {{ i.meta.authorized ? `${m.settings.site(String(i.meta.siteId))}${(i.meta.lastTest as any)?.name ? `, ${(i.meta.lastTest as any).name}` : ''}.` : m.settings.notSignedIn }}
                  <template v-if="i.meta.credits">
                    {{ m.settings.credits(i.credits.today, i.credits.dailyCap, (i.meta.credits as any).month, (i.meta.credits as any).monthUsed, i.credits.monthly) }}
                  </template>
                </p>
              </template>
              <template v-if="i.provider === 'hue'">
                <p class="small muted">{{ m.settings.hueCallback }} <code class="copy">{{ i.redirectUri }}</code></p>
                <p v-if="i.configured" class="small muted">{{ i.meta.authorized ? m.settings.hueLamps(Number(i.meta.lights ?? 0)) : m.settings.hueNotSignedIn }}</p>
              </template>
              <template v-if="i.provider === 'nest'">
                <p class="small muted">{{ m.settings.nestCallback }} <code class="copy">{{ i.redirectUri }}</code></p>
                <p v-if="i.configured" class="small muted">{{ i.meta.authorized ? m.settings.nestCameras(Number(i.meta.cameras ?? 0)) : m.settings.nestNotSignedIn }}</p>
                <p v-if="i.configured && isOwner" class="small muted">{{ m.settings.nestEvents }} <code class="copy">{{ i.eventsUrl }}</code></p>
                <p v-if="i.configured && i.meta.authorized" class="small muted">
                  {{ i.meta.lastEventAt ? m.settings.nestLastEvent(lastEventText(i.meta)) : m.settings.nestNoEvents }}
                  <template v-if="(i.meta.lastEvent as any)?.outcome">{{ m.settings.nestOutcome[(i.meta.lastEvent as any).outcome]?.((i.meta.lastEvent as any).sent) }}</template>
                </p>
              </template>
              <template v-if="i.provider === 'sonos'">
                <p class="small muted">{{ m.settings.sonosCallback }} <code class="copy">{{ i.redirectUri }}</code></p>
                <p v-if="i.configured" class="small muted">{{ i.meta.authorized ? m.settings.sonosSpeakers(sonosSpeakerList(i.meta).length) : m.settings.sonosNotSignedIn }}</p>
                <p v-if="i.configured && i.meta.authorized && isOwner" class="small muted">{{ m.settings.doorbellBelow }} <NuxtLink to="/settings/sonos">{{ m.settings.sections.sonos }}</NuxtLink>.</p>
              </template>
              <template v-if="i.provider === 'midea' && i.configured && i.status === 'ok'">
                <p class="small muted">
                  {{ m.settings.aircoFound(((i.meta.aircos as any[]) ?? []).length) }}
                  {{ m.settings.aircoBelow }} <NuxtLink to="/settings/airco">{{ m.settings.sections.airco }}</NuxtLink>.
                </p>
              </template>
              <p v-if="i.provider === 'connectlife' && i.configured && i.status === 'ok'" class="small muted">
                {{ m.settings.dryerFound(((i.meta.dryers as any[]) ?? []).map((d) => d.name)) }}
                {{ m.settings.aircoBelow }} <NuxtLink to="/settings/appliances">{{ m.settings.sections.appliances }}</NuxtLink>.
              </p>
              <template v-if="i.provider === 'tuya' && i.configured">
                <p v-if="i.meta.authorized && i.meta.sensor" class="small muted">{{ m.settings.tuyaSensor(String(i.meta.sensor)) }}</p>
                <!-- The Smart Life app scans this to sign WattsWise in; polled until confirmed or expired -->
                <div v-else-if="!i.meta.authorized && tuyaQr && isOwner" class="tuya-qr">
                  <p class="small">{{ m.settings.tuyaScan }}</p>
                  <!-- eslint-disable-next-line vue/no-v-html -->
                  <div class="qr" role="img" :aria-label="m.settings.tuyaScan" v-html="tuyaQr" />
                </div>
                <p v-else-if="!i.meta.authorized" class="small muted">{{ m.settings.tuyaNotSignedIn }}</p>
              </template>
              <p v-if="i.provider === 'tibber_app' && i.configured" class="small muted">
                {{ m.settings.tibberApp((i.meta.vehicles as any[])?.length ?? 0, (i.meta.chargers as any[])?.length ?? 0) }}
              </p>
              <template v-if="isOwner">
                <label v-for="f in INFO[i.provider]!.fields" :key="f.key" class="field">
                  <span>{{ m.settings.fields[f.key] ?? f.key }}</span>
                  <input v-model="forms[i.provider]![f.key]" :type="f.secret ? 'password' : 'text'" :placeholder="i.configured ? m.settings.keepSaved : ''" autocomplete="off" />
                </label>
                <label v-if="i.provider === 'tibber' && (i.meta.homes as any[])?.length > 1" class="field">
                  <span>{{ m.settings.home }}</span>
                  <select v-model="homeId">
                    <option v-for="h in i.meta.homes as any[]" :key="h.id" :value="h.id">{{ h.name }}</option>
                  </select>
                </label>
                <div class="row">
                  <button class="primary" type="submit" :disabled="busy === i.provider">{{ busy === i.provider ? m.settings.testing : m.settings.saveTest }}</button>
                  <button v-if="i.provider === 'solaredge' && i.configured" type="button" :disabled="busy === 'se-auth'" @click="signInSolarEdge">
                    {{ i.meta.authorized ? m.settings.signInAgain : m.settings.signIn }}
                  </button>
                  <button v-if="i.provider === 'hue' && i.configured" type="button" :disabled="busy === 'hue-auth'" @click="signInHue">
                    {{ i.meta.authorized ? m.settings.signInAgain : m.settings.hueSignIn }}
                  </button>
                  <button v-if="i.provider === 'nest' && i.configured" type="button" :disabled="busy === 'nest-auth'" @click="signInNest">
                    {{ i.meta.authorized ? m.settings.signInAgain : m.settings.nestSignIn }}
                  </button>
                  <button v-if="i.provider === 'sonos' && i.configured" type="button" :disabled="busy === 'sonos-auth'" @click="signInSonos">
                    {{ i.meta.authorized ? m.settings.signInAgain : m.settings.sonosSignIn }}
                  </button>
                  <button v-if="i.configured" type="button" class="danger" @click="remove(i.provider)">{{ m.settings.disconnect }}</button>
                  <span v-if="results[i.provider]" class="small" :class="results[i.provider]!.ok ? 'pos' : 'error'">{{ results[i.provider]!.text }}</span>
                </div>
              </template>
            </form>
          </details>
        </div>
      </section>
    </template>
    <template v-if="section === 'sonos'">
      <!-- Sonos not signed in yet (or a member, who can't change it): where to start -->
      <section v-if="!loadError && (!sonos?.meta.authorized || !isOwner)" class="group">
        <p class="foot">{{ isOwner ? m.settings.sonosFirst : m.settings.ownerOnly }} <NuxtLink v-if="isOwner" to="/settings/connections">{{ m.settings.sections.connections }}</NuxtLink></p>
      </section>
      <!-- The speakers as they play now, a card per group: pause, volume and which speakers play together -->
      <SonosRooms v-if="sonos?.configured && sonos.meta.authorized && isOwner" />
      <!-- The doorbell: which speaker plays it and what it sounds like. A section of its own, where you look for it;
           the Security tab links here (/settings/sonos#doorbell) -->
      <section v-if="sonos?.configured && sonos.meta.authorized && isOwner" id="doorbell" class="group">
        <h3 class="section-title">{{ m.settings.doorbellTitle }}</h3>
        <!-- The doorbell on a speaker: saved as it changes, like the other settings -->
        <div class="doorbell">
          <label class="field-row">
            <span class="stack-text"><span class="title">{{ m.settings.sonosDoorbell.enabled }}</span><span class="small muted">{{ m.settings.sonosDoorbell.enabledHelp }}</span></span>
            <span class="switch"><input v-model="doorbell.enabled" type="checkbox" :disabled="!doorbell.playerId" @change="saveDoorbell({ enabled: doorbell.enabled })" /><span /></span>
          </label>
          <label class="field">
            <span>{{ m.settings.sonosDoorbell.speaker }}</span>
            <select v-model="doorbell.playerId" @change="saveDoorbell({ playerId: doorbell.playerId })">
              <option :value="null">{{ m.settings.sonosDoorbell.pick }}</option>
              <option v-for="s in sonosSpeakerList(sonos.meta)" :key="s.id" :value="s.id" :disabled="!s.audioClip">
                {{ s.audioClip ? s.name : m.settings.sonosDoorbell.cannot(s.name) }}
              </option>
            </select>
          </label>
          <label class="field">
            <span>{{ m.settings.sonosDoorbell.volume(doorbell.volume) }}</span>
            <input
              v-model.number="doorbell.volume" type="range" min="5" max="100" step="5" class="range" :style="{ '--p': (doorbell.volume - 5) / 95 }"
              @change="saveDoorbell({ volume: doorbell.volume })"
            />
          </label>
          <label class="field">
            <span>{{ m.settings.sonosDoorbell.sound }}</span>
            <select v-model="doorbell.sound" @change="saveDoorbell({ sound: doorbell.sound })">
              <option v-for="s in BUILTIN_SOUNDS" :key="s" :value="s">{{ m.settings.sonosDoorbell.sounds[s] }}</option>
              <option v-for="s in sounds" :key="s.id" :value="`custom:${s.id}`">{{ s.name }}</option>
            </select>
          </label>
          <label class="field-row">
            <span class="stack-text"><span class="title">{{ m.settings.sonosDoorbell.seasonal }}</span><span class="small muted">{{ m.settings.sonosDoorbell.seasonalHelp }}</span></span>
            <span class="switch"><input v-model="doorbell.seasonal" type="checkbox" @change="saveDoorbell({ seasonal: doorbell.seasonal })" /><span /></span>
          </label>
          <!-- Own sounds: MP3 or WAV, sent as base64 and kept on the server, where the speaker fetches them -->
          <div v-if="sounds.length" class="sounds">
            <div v-for="s in sounds" :key="s.id" class="sound-row">
              <span class="small">{{ s.name }} <span class="muted">· {{ s.mime === 'audio/wav' ? 'WAV' : 'MP3' }}, {{ Math.max(1, Math.round(s.bytes / 1000)) }} kB</span></span>
              <button type="button" class="plain danger small" @click="removeSound(s.id)">{{ m.settings.sonosDoorbell.remove }}</button>
            </div>
          </div>
          <label class="upload">
            <input type="file" accept="audio/mpeg,audio/mp3,audio/wav,audio/x-wav,.mp3,.wav" :disabled="busy === 'sound-upload'" @change="uploadSound" />
            <span class="small">{{ busy === 'sound-upload' ? m.settings.sonosDoorbell.uploading : m.settings.sonosDoorbell.upload }}</span>
          </label>
          <p class="small muted">{{ m.settings.sonosDoorbell.uploadHelp }}</p>
          <div class="row">
            <button type="button" :disabled="!doorbell.playerId || busy === 'sonos-test'" @click="testDoorbell">
              {{ busy === 'sonos-test' ? m.settings.sonosDoorbell.testing : m.settings.sonosDoorbell.test }}
            </button>
            <span v-if="doorbellMsg" class="small" :class="doorbellMsg.ok ? 'pos' : 'error'" role="status">{{ doorbellMsg.text }}</span>
          </div>
          <p v-if="sonos.meta.lastRing" class="small muted">{{ lastRingText(sonos.meta.lastRing as any) }}</p>
        </div>
      </section>
      <!-- Morning music: a favorite or playlist at a set time on speakers grouped together. The Sonos app's own alarm
           can only use one speaker, and its presets can't be scheduled -->
      <section v-if="sonos?.configured && sonos.meta.authorized && isOwner" id="morning" class="group">
        <h3 class="section-title">{{ m.settings.morningTitle }}</h3>
        <div class="doorbell">
          <label class="field-row">
            <span class="stack-text"><span class="title">{{ m.settings.sonosMorning.enabled }}</span><span class="small muted">{{ m.settings.sonosMorning.enabledHelp }}</span></span>
            <span class="switch"><input v-model="morning.enabled" type="checkbox" :disabled="!morning.playerIds.length || !morning.source" @change="saveMorning({ enabled: morning.enabled })" /><span /></span>
          </label>
          <label class="field-row">
            <span class="title">{{ m.settings.sonosMorning.time }}</span>
            <input v-model="morning.time" class="time" type="time" step="60" required @change="morning.time && saveMorning({ time: morning.time })" />
          </label>
          <div class="field">
            <span class="field-label">{{ m.settings.sonosMorning.days }}</span>
            <!-- One row of day toggles, Monday first, in the ink of the segmented controls -->
            <div class="days" role="group" :aria-label="m.settings.sonosMorning.days">
              <button
                v-for="d in [1, 2, 3, 4, 5, 6, 0]" :key="d" type="button" class="day" :class="{ on: morning.days.includes(d) }"
                :aria-pressed="morning.days.includes(d)" @click="toggleDay(d)"
              >
                {{ m.settings.sonosMorning.dayNames[d] }}
              </button>
            </div>
          </div>
          <div class="field">
            <span class="field-label">{{ m.settings.sonosMorning.speakers }}</span>
            <div class="speakers">
              <label v-for="s in sonosSpeakerList(sonos.meta)" :key="s.id" class="speaker">
                <span>{{ s.name }}</span>
                <span class="switch"><input type="checkbox" :checked="morning.playerIds.includes(s.id)" @change="toggleSpeaker(s.id)" /><span /></span>
              </label>
            </div>
          </div>
          <div class="field">
            <div class="field-head">
              <label for="morning-music" class="field-label">{{ m.settings.sonosMorning.music }}</label>
              <button type="button" class="plain small" :disabled="busy === 'sonos-music'" @click="loadMusic(true)">
                {{ busy === 'sonos-music' ? m.settings.sonosMorning.loadingMusic : m.settings.sonosMorning.loadMusic }}
              </button>
            </div>
            <select
              id="morning-music" :value="morning.source ? `${morning.source.kind}:${morning.source.id}` : ''" @focus="loadMusic" @change="pickMusic(($event.target as HTMLSelectElement).value)">
              <option value="">{{ m.settings.sonosMorning.pickMusic }}</option>
              <option v-if="morning.source && !musicHas(morning.source)" :value="`${morning.source.kind}:${morning.source.id}`">{{ morning.source.name }}</option>
              <optgroup v-if="music.favorites.length" :label="m.settings.sonosMorning.favorites">
                <option v-for="f in music.favorites" :key="f.id" :value="`favorite:${f.id}`">{{ f.service ? `${f.name} · ${f.service}` : f.name }}</option>
              </optgroup>
              <optgroup v-if="music.playlists.length" :label="m.settings.sonosMorning.playlists">
                <option v-for="p in music.playlists" :key="p.id" :value="`playlist:${p.id}`">{{ p.name }}</option>
              </optgroup>
            </select>
          </div>
          <p v-if="musicLoaded && !music.favorites.length && !music.playlists.length" class="small muted">{{ m.settings.sonosMorning.noMusic }}</p>
          <label class="field">
            <span>{{ m.settings.sonosMorning.volume(morning.volume) }}</span>
            <input
              v-model.number="morning.volume" type="range" min="5" max="100" step="5" class="range" :style="{ '--p': (morning.volume - 5) / 95 }"
              @change="saveMorning({ volume: morning.volume })"
            />
          </label>
          <label class="field-row">
            <span class="title">{{ m.settings.sonosMorning.shuffle }}</span>
            <span class="switch"><input v-model="morning.shuffle" type="checkbox" @change="saveMorning({ shuffle: morning.shuffle })" /><span /></span>
          </label>
          <div class="row">
            <button type="button" :disabled="!morning.playerIds.length || !morning.source || busy === 'sonos-morning'" @click="testMorning">
              {{ busy === 'sonos-morning' ? m.settings.sonosMorning.testing : m.settings.sonosMorning.test }}
            </button>
            <span v-if="morningMsg" class="small" :class="morningMsg.ok ? 'pos' : 'error'" role="status">{{ morningMsg.text }}</span>
          </div>
          <p v-if="lastMorning" class="small muted">{{ lastMorningText(lastMorning) }}</p>
        </div>
      </section>
    </template>
    <template v-if="section === 'airco'">
      <section v-if="!loadError && !midea?.configured" class="group">
        <p class="foot">{{ isOwner ? m.settings.aircoFirst : m.settings.ownerOnly }} <NuxtLink v-if="isOwner" to="/settings/connections">{{ m.settings.sections.connections }}</NuxtLink></p>
      </section>
      <AircoPanel v-if="midea?.configured" />
    </template>
    <template v-if="section === 'appliances'">
      <section v-if="!loadError && !connectlife?.configured" class="group">
        <p class="foot">{{ isOwner ? m.settings.appliancesFirst : m.settings.ownerOnly }} <NuxtLink v-if="isOwner" to="/settings/connections">{{ m.settings.sections.connections }}</NuxtLink></p>
      </section>
      <DryerPanel v-if="connectlife?.configured" />
    </template>
    <template v-if="section === 'account'">
      <HouseholdSection />
      <section class="group">
        <h3 class="section-title">{{ m.settings.account }}</h3>
        <div class="list">
          <div class="list-row indent">
            <div class="lead"><span class="icon-tile"><AppIcon name="person" /></span><span class="title">{{ me?.email }}</span></div>
          </div>
          <details class="conn">
            <summary class="list-row indent">
              <div class="lead"><span class="icon-tile"><AppIcon name="key" /></span><span class="title">{{ m.settings.changePassword }}</span></div>
              <AppIcon name="chevron" class="chev" />
            </summary>
            <form class="conn-body" @submit.prevent="savePassword">
              <!-- The email is there for password managers, which save the new password under it -->
              <input :value="me?.email" type="email" autocomplete="username" hidden readonly />
              <label class="field"><span>{{ m.settings.currentPassword }}</span><input v-model="pw.current" type="password" autocomplete="current-password" required /></label>
              <label class="field"><span>{{ m.settings.newPassword }}</span><input v-model="pw.next" type="password" autocomplete="new-password" required minlength="8" /></label>
              <div class="row">
                <button class="primary" type="submit" :disabled="busy === 'password'">{{ m.settings.savePassword }}</button>
                <span v-if="pwMsg" class="small" :class="pwMsg.ok ? 'pos' : 'error'" role="status">{{ pwMsg.text }}</span>
              </div>
            </form>
          </details>
          <NuxtLink v-if="isAdmin" to="/admin" class="list-row indent admin-link">
            <div class="lead"><span class="icon-tile"><AppIcon name="sliders" /></span><span class="title">{{ m.admin.title }}</span></div>
            <AppIcon name="chevron" class="chev" />
          </NuxtLink>
          <div class="list-row">
            <button class="plain" :disabled="busy === 'export'" @click="downloadData">{{ busy === 'export' ? m.settings.preparing : m.settings.downloadData }}</button>
            <span v-if="exportError" class="small error" role="status">{{ exportError }}</span>
          </div>
          <NuxtLink v-for="doc in ['privacy', 'terms', 'steering'] as const" :key="doc" :to="`/legal/${doc}?from=/settings/account`" class="list-row indent">
            <span class="title">{{ m.legal.docs[doc] }}</span>
            <AppIcon name="chevron" class="chev" />
          </NuxtLink>
          <div class="list-row"><button class="plain danger" @click="logout">{{ m.settings.logOut }}</button></div>
          <div class="list-row"><button class="plain danger" @click="logoutAll">{{ m.settings.logOutAll }}</button></div>
          <details class="conn">
            <summary class="list-row"><span class="title danger-text">{{ m.settings.deleteAccount }}</span><AppIcon name="chevron" class="chev" /></summary>
            <form class="conn-body" @submit.prevent="deleteAccount">
              <p class="small">{{ isOwner ? m.settings.deleteOwner(me?.site.name ?? '') : m.settings.deleteMember }}</p>
              <input :value="me?.email" type="email" autocomplete="username" hidden readonly />
              <label class="field"><span>{{ m.settings.currentPassword }}</span><input v-model="del.password" type="password" autocomplete="current-password" required /></label>
              <div class="row">
                <button class="primary danger-fill" type="submit" :disabled="busy === 'delete'">{{ busy === 'delete' ? m.settings.deleting : m.settings.deleteForever }}</button>
                <span v-if="del.error" class="small error" role="status">{{ del.error }}</span>
              </div>
            </form>
          </details>
        </div>
      </section>
    </template>
  </div>
</template>

<script setup lang="ts">
import { renderSVG } from 'uqr'
import type { Locale } from '~/composables/useLocale'
import type { SettingsSection } from '~/utils/settingsSections'

defineProps<{ section: SettingsSection }>()
const flow = useFlowView()
const solar = useSolarCount()
const { m, locale, setLocale, serverText } = useLocale()
const api = useApi()
const { setToken, me, loadMe, experimental, isAdmin } = useAuth()
const push = usePush()
// Steering and the connections are the owner's; a member sees them but can't change them
const isOwner = computed(() => me.value?.member === 'owner')
// Car, camera and dryer notifications only exist with the experimental integrations
const pushTopics = computed(() => PUSH_TOPICS.filter((t) => !['car', 'doorbell', 'camera', 'appliance'].includes(t) || experimental.value))

function pickLocale(l: Locale) {
  setLocale(l)
  // Notifications on this device follow the new language
  push.syncLocale()
}

// Titles, help texts and field labels are in m.settings
type Field = { key: string; secret?: boolean }
const INFO: Record<string, { icon: string; tile: string; fields: Field[] }> = {
  tibber: { icon: 'bolt', tile: 'var(--sys-blue)', fields: [{ key: 'token', secret: true }] },
  solaredge: { icon: 'sun', tile: 'var(--c-discharge)', fields: [{ key: 'clientId' }, { key: 'clientSecret', secret: true }] },
  ecoflow_official: { icon: 'key', tile: 'var(--surface-3)', fields: [{ key: 'accessKey', secret: true }, { key: 'secretKey', secret: true }] },
  zeekr: {
    icon: 'car',
    tile: 'var(--sys-blue)',
    fields: [
      { key: 'username' },
      { key: 'password', secret: true },
      { key: 'hmacAccessKey', secret: true },
      { key: 'hmacSecretKey', secret: true },
      { key: 'passwordPublicKey', secret: true },
      { key: 'prodSecret', secret: true },
      { key: 'vinKey', secret: true },
      { key: 'vinIv', secret: true },
    ],
  },
  tibber_app: { icon: 'plug', tile: 'var(--sys-blue)', fields: [{ key: 'email' }, { key: 'password', secret: true }] },
  hue: { icon: 'bulb', tile: 'var(--surface-3)', fields: [{ key: 'clientId' }, { key: 'clientSecret', secret: true }] },
  nest: { icon: 'camera', tile: 'var(--surface-3)', fields: [{ key: 'projectId' }, { key: 'clientId' }, { key: 'clientSecret', secret: true }] },
  sonos: { icon: 'speaker', tile: 'var(--surface-3)', fields: [{ key: 'clientId' }, { key: 'clientSecret', secret: true }] },
  abrp: { icon: 'route', tile: 'var(--sys-blue)', fields: [{ key: 'apiKey', secret: true }] },
  midea: { icon: 'snowflake', tile: 'var(--sys-blue)', fields: [{ key: 'email' }, { key: 'password', secret: true }] },
  tuya: { icon: 'house', tile: 'var(--surface-3)', fields: [{ key: 'userCode' }] },
  connectlife: { icon: 'dryer', tile: 'var(--surface-3)', fields: [{ key: 'email' }, { key: 'password', secret: true }] },
}

const integrations = ref<any[]>([])
// Tuya: the QR code for the Smart Life app while a sign-in is waiting, and the poll that finishes it
const tuya = computed(() => integrations.value.find((i) => i.provider === 'tuya'))
const tuyaQr = computed(() => {
  const t = tuya.value?.meta?.qrToken
  return typeof t === 'string' && !tuya.value?.meta?.authorized ? renderSVG(`tuyaSmart--qrLogin?token=${t}`, { border: 2 }) : ''
})
let tuyaPoll: ReturnType<typeof setInterval> | undefined
function stopTuyaPoll() {
  if (tuyaPoll) clearInterval(tuyaPoll)
  tuyaPoll = undefined
}
function startTuyaPoll() {
  stopTuyaPoll()
  const until = Date.now() + 5 * 60_000
  tuyaPoll = setInterval(async () => {
    if (Date.now() > until) {
      stopTuyaPoll()
      results.tuya = { ok: false, text: m.value.settings.tuyaExpired }
      return
    }
    try {
      const r: any = await api('/api/tuya/login', { method: 'POST' })
      if (r?.expired) {
        stopTuyaPoll()
        results.tuya = { ok: false, text: m.value.settings.tuyaExpired }
      } else if (r?.done) {
        stopTuyaPoll()
        results.tuya = r.error ? { ok: false, text: r.error } : { ok: true, text: m.value.settings.connected }
        haptic(r.error ? 'error' : 'success')
        await load()
      }
    } catch {
      // A missed poll is tried again on the next tick
    }
  }, 3000)
}
onBeforeUnmount(stopTuyaPoll)
// A QR code still waiting when the page opens (or after a reload) is polled too
watch(tuyaQr, (qr) => {
  if (qr && !tuyaPoll && isOwner.value) startTuyaPoll()
})

const forms = reactive<Record<string, Record<string, string>>>({ tibber: {}, solaredge: {}, ecoflow_official: {}, zeekr: {}, tibber_app: {}, hue: {}, nest: {}, sonos: {}, abrp: {}, midea: {}, tuya: {}, connectlife: {} })
const results = reactive<Record<string, { ok: boolean; text: string } | undefined>>({})
const busy = ref('')
const homeId = ref('')
const devs = ref<any[]>([])
const strategy = ref<any>(null)
type Msg = { ok: boolean; text: string } | null
const strategyMsg = ref<Msg>(null)
const deviceMsg = ref<{ id: number; ok: boolean; text: string } | null>(null)
// The cars only exist with the experimental integrations; tibberCars are the ones in the Tibber app to pick from
const cars = ref<any[]>([])
const carMsg = ref<{ id: number; ok: boolean; text: string } | null>(null)
const ere = ref<number | null>(null)
const ereMsg = ref<Msg>(null)
const tibberCars = computed<{ id: string; name: string }[]>(() => (integrations.value.find((i) => i.provider === 'tibber_app')?.meta.vehicles as any[]) ?? [])
// With ABRP connected each car gets a token field; a typed token is sent once and then cleared, never shown back
const abrpOn = computed(() => !!integrations.value.find((i) => i.provider === 'abrp')?.configured)
const abrpTokens = reactive<Record<number, string>>({})

const pct = reactive({ reserveSoc: 10, maxSoc: 100, roundTripEfficiency: 85 })

// Steering and Follow/Monitor are one decision for the person: who decides what the batteries do
type Control = 'ecoflow_ai' | 'wattwise' | 'monitor'
const control = ref<{ steering: 'ecoflow_ai' | 'wattwise' | null; controlMode: 'auto' | 'manual' } | null>(null)
const controlMsg = ref<Msg>(null)
const consent = ref<{ ask: (version: string) => Promise<boolean> } | null>(null)
const controlChoice = computed<Control | null>(() => {
  if (!control.value) return null
  if (control.value.steering === 'ecoflow_ai') return 'ecoflow_ai'
  return control.value.controlMode === 'manual' ? 'monitor' : 'wattwise'
})
// EcoFlow AI is only a choice when the EcoFlow developer API is connected
const controlOptions = computed<Control[]>(() => [...(control.value?.steering ? ['ecoflow_ai' as const] : []), 'wattwise', 'monitor'])

async function setControl(v: Control) {
  const cur = control.value
  if (!cur || v === controlChoice.value) return
  busy.value = 'control'
  controlMsg.value = null
  const steer = (steering: string) => api('/api/ecoflow/steering', { method: 'PUT', body: { steering } })
  const mode = (controlMode: string) => api('/api/plan/override', { method: 'POST', body: { controlMode } })
  // Turning WattsWise steering on asks for the steering disclaimer first (409 with data.consent), then tries again
  const withConsent = async (call: () => Promise<unknown>) => {
    try {
      return await call()
    } catch (e: any) {
      const c = e?.data?.data
      if (e?.statusCode !== 409 || c?.consent !== 'steering') throw e
      if (!(await consent.value?.ask(c.version))) throw new Error(m.value.consent.declined)
      return call()
    }
  }
  try {
    if (v === 'ecoflow_ai') await steer('ecoflow_ai')
    else if (v === 'monitor') {
      // Stop sending first, so handing over from EcoFlow AI doesn't push a plan step on the way
      if (cur.controlMode !== 'manual') await mode('manual')
      if (cur.steering === 'ecoflow_ai') await steer('wattwise')
    } else {
      if (cur.steering === 'ecoflow_ai') await withConsent(() => steer('wattwise'))
      if (cur.controlMode !== 'auto') await withConsent(() => mode('auto'))
    }
    controlMsg.value = { ok: true, text: m.value.settings.controlDone[v] }
  } catch (e: any) {
    controlMsg.value = { ok: false, text: serverText(e?.data?.statusMessage) || e?.message || m.value.settings.switchFailed }
  } finally {
    haptic(controlMsg.value?.ok ? 'success' : 'error')
    const plan: any = await api('/api/plan').catch(() => null)
    if (plan) control.value = { steering: plan.steering, controlMode: plan.controlMode }
    busy.value = ''
  }
}

async function load() {
  // Only the connections this version of the app knows. An app that was still open from before a deploy (or an older
  // iOS build) can get a provider from the server that it has no icon, fields or texts for, and must not crash on it.
  integrations.value = ((await api('/api/integrations')) as any[]).filter((i) => INFO[i.provider] && (m.value.settings.info as Record<string, unknown>)[i.provider])
  const t = integrations.value.find((i) => i.provider === 'tibber')
  homeId.value = (t?.meta.homeId as string) ?? ''
  setDoorbell(integrations.value.find((i) => i.provider === 'sonos')?.meta)
  setMorning(integrations.value.find((i) => i.provider === 'sonos')?.meta)
  await loadSounds()
  devs.value = await api('/api/devices')
  const plan: any = await api('/api/plan')
  control.value = { steering: plan.steering, controlMode: plan.controlMode }
  setStrategy(plan.strategy)
  await loadMe(true)
  cars.value = experimental.value ? await api<any[]>('/api/vehicles') : []
  ere.value = cars.value[0]?.ereEurPerKwh ?? null
}

async function save(provider: string) {
  busy.value = provider
  results[provider] = undefined
  const f = forms[provider]!
  const filled = INFO[provider]!.fields.every((x) => f[x.key])
  try {
    const r: any = await api(`/api/integrations/${provider}`, {
      method: 'PUT',
      body: { ...(filled ? { credentials: f } : {}), meta: provider === 'tibber' && homeId.value ? { homeId: homeId.value } : {} },
    })
    if (typeof r !== 'object' || r === null) throw new Error(m.value.settings.unexpected)
    results[provider] = !r.ok
      ? { ok: false, text: r.error ?? m.value.settings.testFailed }
      : {
          ok: true,
          text: !r.meta.authorized && provider === 'solaredge' ? m.value.settings.nowSignIn : !r.meta.authorized && provider === 'hue'
              ? m.value.settings.nowSignInHue
              : !r.meta.authorized && provider === 'nest'
                ? m.value.settings.nowSignInNest
                : !r.meta.authorized && provider === 'sonos'
                  ? m.value.settings.nowSignInSonos
                  : m.value.settings.connected,
        }
    forms[provider] = {}
    await load()
    if (provider === 'tuya' && r.ok && r.meta?.qrToken && !r.meta.authorized) {
      results.tuya = { ok: true, text: m.value.settings.tuyaScan }
      startTuyaPoll()
    }
  } catch (e: any) {
    results[provider] = { ok: false, text: serverText(e?.data?.statusMessage) || e?.message || m.value.common.failed }
  } finally {
    haptic(results[provider]?.ok ? 'success' : 'error')
    busy.value = ''
  }
}

const solarEdgeSignIn = useSolarEdgeSignIn()
// On the web this leaves for SolarEdge (the result comes back in ?solaredge); in the iOS app it returns here
async function signInSolarEdge() {
  busy.value = 'se-auth'
  try {
    const se = await solarEdgeSignIn()
    await safeLoad()
    if (se) results.solaredge = seResult(se)
  } catch (e: any) {
    results.solaredge = { ok: false, text: serverText(e?.data?.statusMessage) || m.value.common.failed }
  }
  if (results.solaredge) haptic(results.solaredge.ok ? 'success' : 'error')
  busy.value = ''
}
const hueSignIn = useSolarEdgeSignIn('hue')
// Philips Hue signs in the same way: away to Hue on the web (back with ?hue), in a sheet in the iOS app
async function signInHue() {
  busy.value = 'hue-auth'
  try {
    const r = await hueSignIn()
    await safeLoad()
    if (r) results.hue = seResult(r)
  } catch (e: any) {
    results.hue = { ok: false, text: serverText(e?.data?.statusMessage) || m.value.common.failed }
  }
  if (results.hue) haptic(results.hue.ok ? 'success' : 'error')
  busy.value = ''
}
const nestSignIn = useSolarEdgeSignIn('nest')
// Google Nest too: away to Google's Partner Connections Manager (back with ?nest), in a sheet in the iOS app
async function signInNest() {
  busy.value = 'nest-auth'
  try {
    const r = await nestSignIn()
    await safeLoad()
    if (r) results.nest = seResult(r)
  } catch (e: any) {
    results.nest = { ok: false, text: serverText(e?.data?.statusMessage) || m.value.common.failed }
  }
  if (results.nest) haptic(results.nest.ok ? 'success' : 'error')
  busy.value = ''
}
const sonosSignIn = useSolarEdgeSignIn('sonos')
// Sonos signs in the same way: away to Sonos on the web (back with ?sonos), in a sheet in the iOS app
async function signInSonos() {
  busy.value = 'sonos-auth'
  try {
    const r = await sonosSignIn()
    await safeLoad()
    if (r) results.sonos = seResult(r)
  } catch (e: any) {
    results.sonos = { ok: false, text: serverText(e?.data?.statusMessage) || m.value.common.failed }
  }
  if (results.sonos) haptic(results.sonos.ok ? 'success' : 'error')
  busy.value = ''
}

// The doorbell on Sonos: which speaker, how loud, which sound
type Speaker = { id: string; name: string; audioClip: boolean }
const sonos = computed(() => integrations.value.find((i) => i.provider === 'sonos'))
const midea = computed(() => integrations.value.find((i) => i.provider === 'midea'))
const connectlife = computed(() => integrations.value.find((i) => i.provider === 'connectlife'))
const sonosSpeakerList = (meta: Record<string, any>): Speaker[] => (Array.isArray(meta.speakers) ? meta.speakers : [])
const BUILTIN_SOUNDS = ['dingdong', 'westminster', 'drie-tonen', 'ouderwets', 'vrolijk', 'halloween', 'kerst', 'chime']
const doorbell = reactive<{ enabled: boolean; playerId: string | null; volume: number; sound: string; seasonal: boolean }>({
  enabled: false,
  playerId: null,
  volume: 45,
  sound: 'dingdong',
  seasonal: true,
})
const doorbellMsg = ref<Msg>(null)
function setDoorbell(meta: Record<string, any> | undefined) {
  const d = meta?.doorbell ?? {}
  Object.assign(doorbell, { enabled: d.enabled === true, playerId: d.playerId ?? null, volume: Number(d.volume ?? 45), sound: d.sound ?? 'dingdong', seasonal: d.seasonal !== false })
}
async function saveDoorbell(patch: Partial<typeof doorbell>) {
  doorbellMsg.value = null
  // Picking no speaker switches the doorbell off too
  const body = patch.playerId === null ? { ...patch, enabled: false } : patch
  try {
    const r: any = await api('/api/sonos/doorbell', { method: 'PUT', body })
    Object.assign(doorbell, { enabled: r.enabled, playerId: r.playerId, volume: r.volume, sound: r.sound, seasonal: r.seasonal })
    doorbellMsg.value = { ok: true, text: m.value.settings.sonosDoorbell.saved }
  } catch (e: any) {
    doorbellMsg.value = { ok: false, text: whyNot(e) }
    setDoorbell(integrations.value.find((i) => i.provider === 'sonos')?.meta)
  }
}
// The owner's own sounds, loaded with the rest when Sonos is signed in
type Sound = { id: number; name: string; mime: string; bytes: number }
const sounds = ref<Sound[]>([])
async function loadSounds() {
  const sonos = integrations.value.find((i) => i.provider === 'sonos')
  sounds.value = sonos?.meta.authorized ? await api<Sound[]>('/api/sonos/sounds').catch(() => []) : []
}
async function uploadSound(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  doorbellMsg.value = null
  if (file.size > 1_000_000) {
    doorbellMsg.value = { ok: false, text: serverText('The sound file is larger than 1 MB') }
    return
  }
  busy.value = 'sound-upload'
  try {
    const data = await new Promise<string>((resolve, reject) => {
      const r = new FileReader()
      r.onload = () => resolve(String(r.result))
      r.onerror = () => reject(r.error)
      r.readAsDataURL(file)
    })
    const s: any = await api('/api/sonos/sounds', { method: 'POST', body: { name: file.name, data } })
    await loadSounds()
    // A new sound is what the owner wants to hear: pick it straight away
    await saveDoorbell({ sound: `custom:${s.id}` })
  } catch (e: any) {
    doorbellMsg.value = { ok: false, text: serverText(e?.data?.statusMessage) || m.value.common.failed }
  }
  busy.value = ''
}
async function removeSound(id: number) {
  doorbellMsg.value = null
  try {
    await api(`/api/sonos/sounds/${id}`, { method: 'DELETE' })
    if (doorbell.sound === `custom:${id}`) doorbell.sound = 'dingdong'
    await loadSounds()
  } catch (e: any) {
    doorbellMsg.value = { ok: false, text: serverText(e?.data?.statusMessage) || m.value.common.failed }
  }
}
async function testDoorbell() {
  busy.value = 'sonos-test'
  doorbellMsg.value = null
  try {
    const r: any = await api('/api/sonos/doorbell/test', { method: 'POST' })
    doorbellMsg.value = r.outcome === 'played' ? { ok: true, text: m.value.settings.sonosDoorbell.played } : { ok: false, text: serverText(r.error) || m.value.settings.sonosDoorbell.outcome[r.outcome] || m.value.common.failed }
    await safeLoad()
  } catch (e: any) {
    doorbellMsg.value = { ok: false, text: serverText(e?.data?.statusMessage) || m.value.common.failed }
  }
  haptic(doorbellMsg.value?.ok ? 'success' : 'error')
  busy.value = ''
}
// Morning music on Sonos: time, days, speakers grouped together, a favorite or playlist, volume
type MusicItem = { id: string; name: string; service?: string }
type MorningSource = { kind: 'favorite' | 'playlist'; id: string; name: string }
const morning = reactive<{ enabled: boolean; time: string; days: number[]; playerIds: string[]; source: MorningSource | null; volume: number; shuffle: boolean }>({
  enabled: false,
  time: '07:00',
  days: [1, 2, 3, 4, 5],
  playerIds: [],
  source: null,
  volume: 20,
  shuffle: false,
})
const morningMsg = ref<Msg>(null)
function setMorning(meta: Record<string, any> | undefined) {
  const d = meta?.morning ?? {}
  Object.assign(morning, {
    enabled: d.enabled === true,
    time: d.time ?? '07:00',
    days: Array.isArray(d.days) ? d.days : [1, 2, 3, 4, 5],
    playerIds: Array.isArray(d.players) ? d.players.map((p: any) => p.id) : [],
    source: d.source ?? null,
    volume: Number(d.volume ?? 20),
    shuffle: d.shuffle === true,
  })
}
async function saveMorning(patch: Record<string, unknown>) {
  morningMsg.value = null
  try {
    const r: any = await api('/api/sonos/morning', { method: 'PUT', body: patch })
    setMorning({ morning: r })
    morningMsg.value = { ok: true, text: m.value.settings.sonosMorning.saved }
  } catch (e: any) {
    morningMsg.value = { ok: false, text: whyNot(e) }
    setMorning(sonos.value?.meta)
  }
}
function toggleDay(d: number) {
  const days = morning.days.includes(d) ? morning.days.filter((x) => x !== d) : [...morning.days, d]
  saveMorning({ days })
}
function toggleSpeaker(id: string) {
  const playerIds = morning.playerIds.includes(id) ? morning.playerIds.filter((x) => x !== id) : [...morning.playerIds, id]
  // No speakers left switches the music off too
  saveMorning(playerIds.length ? { playerIds } : { playerIds, enabled: false })
}
// Favorites and playlists come from Sonos when the list is opened, not on every visit to Settings
const music = reactive<{ favorites: MusicItem[]; playlists: MusicItem[] }>({ favorites: [], playlists: [] })
const musicLoaded = ref(false)
async function loadMusic(force: boolean | Event = false) {
  if ((musicLoaded.value && force !== true) || busy.value === 'sonos-music') return
  busy.value = 'sonos-music'
  try {
    const households: Array<{ householdId: string; favorites: MusicItem[]; playlists: MusicItem[] }> = await api('/api/sonos/music')
    const own = sonos.value?.meta.morning?.householdId
    const h = households.find((x) => x.householdId === own) ?? households[0]
    Object.assign(music, { favorites: h?.favorites ?? [], playlists: h?.playlists ?? [] })
    musicLoaded.value = true
  } catch (e: any) {
    morningMsg.value = { ok: false, text: serverText(e?.data?.statusMessage) || m.value.common.failed }
  }
  busy.value = ''
}
const musicHas = (s: MorningSource) => (s.kind === 'favorite' ? music.favorites : music.playlists).some((i) => i.id === s.id)
function pickMusic(value: string) {
  if (!value) return saveMorning({ source: null, enabled: false })
  const i = value.indexOf(':')
  saveMorning({ source: { kind: value.slice(0, i), id: value.slice(i + 1) } })
}
type MorningRun = { at: string; outcome: string; test: boolean; error?: string }
const lastMorning = computed<MorningRun | null>(() => {
  const runs = [sonos.value?.meta.lastMorning, sonos.value?.meta.lastMorningTest].filter(Boolean) as MorningRun[]
  return runs.sort((a, b) => b.at.localeCompare(a.at))[0] ?? null
})
function lastMorningText(r: MorningRun) {
  const when = new Date(r.at).toLocaleString(m.value.dateLocale, { dateStyle: 'short', timeStyle: 'short' })
  return m.value.settings.sonosMorning.last(when, r.test, r.outcome === 'played', r.error ? serverText(r.error) : undefined)
}
async function testMorning() {
  busy.value = 'sonos-morning'
  morningMsg.value = null
  try {
    const r: any = await api('/api/sonos/morning/test', { method: 'POST' })
    morningMsg.value = r.outcome === 'played' ? { ok: true, text: m.value.settings.sonosMorning.played } : { ok: false, text: serverText(r.error) || m.value.common.failed }
    await safeLoad()
  } catch (e: any) {
    morningMsg.value = { ok: false, text: serverText(e?.data?.statusMessage) || m.value.common.failed }
  }
  haptic(morningMsg.value?.ok ? 'success' : 'error')
  busy.value = ''
}
/** "Laatste keer: 13-11-2026 10:42, afgespeeld" */
function lastRingText(r: { at: string; outcome: string; test: boolean; sound?: string; error?: string }) {
  const when = new Date(r.at).toLocaleString(m.value.dateLocale, { dateStyle: 'short', timeStyle: 'short' })
  const own = sounds.value.find((s) => r.sound === `custom:${s.id}`)?.name
  const name = r.sound ? (own ?? m.value.settings.sonosDoorbell.sounds[r.sound]) : undefined
  const outcome = m.value.settings.sonosDoorbell.outcome[r.outcome] ?? r.outcome
  const what = r.outcome === 'failed' && r.error ? r.error : name ? `${outcome} (${name})` : outcome
  return m.value.settings.sonosDoorbell.last(when, r.test, what)
}

/** "13-11-2026 09:43 (aanbellen)": when the last Nest event came in, and what it was */
function lastEventText(meta: Record<string, any>) {
  const when = new Date(String(meta.lastEventAt)).toLocaleString(m.value.dateLocale, { dateStyle: 'short', timeStyle: 'short' })
  const kinds: string[] = meta.lastEvent?.kinds ?? []
  if (!meta.lastEvent) return when
  return `${when} (${(kinds.length ? kinds : ['other']).map((k) => m.value.settings.nestEventKinds[k] ?? k).join(', ')})`
}
const seResult = (se: string) => (se === 'ok' ? { ok: true, text: m.value.settings.connected } : { ok: false, text: se })

async function remove(provider: string) {
  await api(`/api/integrations/${provider}`, { method: 'DELETE' })
  await load()
}

// Settings save as they change (on change, not on every keystroke); the line under each group says what happened
const whyNot = (e: any) => m.value.settings.notSaved(serverText(e?.data?.statusMessage) || m.value.settings.noAnswer)
async function saveDevice(d: any) {
  try {
    await api(`/api/devices/${d.id}`, { method: 'PUT', body: { name: d.name, capacityWh: d.capacityWh, maxChargeW: d.maxChargeW, maxDischargeW: d.maxDischargeW } })
    deviceMsg.value = { id: d.id, ok: true, text: m.value.settings.deviceSaved(d.name || m.value.settings.battery) }
  } catch (e: any) {
    deviceMsg.value = { id: d.id, ok: false, text: whyNot(e) }
  }
}

async function saveCar(c: any) {
  try {
    const token = abrpTokens[c.id]?.trim()
    const body = {
      name: c.name,
      capacityKwh: typeof c.capacityKwh === 'number' ? c.capacityKwh : null,
      ...(tibberCars.value.length ? { tibberVehicleId: c.tibberVehicleId ?? null } : {}),
      ...(token ? { abrpToken: token } : {}),
    }
    await api(`/api/vehicles/${c.id}`, { method: 'PUT', body })
    if (token) {
      abrpTokens[c.id] = ''
      c.abrp = { linked: true, lastSentAt: null, lastError: null }
    }
    carMsg.value = { id: c.id, ok: true, text: m.value.settings.deviceSaved(c.name) }
  } catch (e: any) {
    carMsg.value = { id: c.id, ok: false, text: whyNot(e) }
  }
}
async function removeAbrp(c: any) {
  try {
    await api(`/api/vehicles/${c.id}`, { method: 'PUT', body: { abrpToken: null } })
    c.abrp = { linked: false, lastSentAt: null, lastError: null }
    carMsg.value = { id: c.id, ok: true, text: m.value.settings.deviceSaved(c.name) }
  } catch (e: any) {
    carMsg.value = { id: c.id, ok: false, text: whyNot(e) }
  }
}
async function saveEre() {
  try {
    const v = typeof ere.value === 'number' && ere.value > 0 ? ere.value : null
    await api('/api/vehicles/ere', { method: 'PUT', body: { eurPerKwh: v } })
    ereMsg.value = { ok: true, text: m.value.settings.deviceSaved(m.value.cars.ere.label) }
  } catch (e: any) {
    ereMsg.value = { ok: false, text: whyNot(e) }
  }
}
function setStrategy(s: any) {
  strategy.value = s
  pct.reserveSoc = Math.round(s.reserveSoc * 100)
  pct.maxSoc = Math.round(s.maxSoc * 100)
  pct.roundTripEfficiency = Math.round(s.roundTripEfficiency * 100)
}

// Keyboard steps on a slider fire one change each: wait for a pause before saving
let strategyTimer: ReturnType<typeof setTimeout>
function saveStrategySoon() {
  clearTimeout(strategyTimer)
  strategyTimer = setTimeout(saveStrategy, 400)
}
async function saveStrategy() {
  try {
    // The server clamps out-of-range values; show what it kept
    setStrategy(await api('/api/strategy', {
      method: 'PUT',
      body: { ...strategy.value, reserveSoc: pct.reserveSoc / 100, maxSoc: pct.maxSoc / 100, roundTripEfficiency: pct.roundTripEfficiency / 100 },
    }))
    strategyMsg.value = { ok: true, text: m.value.settings.strategySaved }
  } catch (e: any) {
    strategyMsg.value = { ok: false, text: whyNot(e) }
  }
}

const pw = reactive({ current: '', next: '' })
const pwMsg = ref<Msg>(null)
async function savePassword() {
  busy.value = 'password'
  pwMsg.value = null
  try {
    await api('/api/auth/password', { method: 'PUT', body: { current: pw.current, password: pw.next } })
    pw.current = pw.next = ''
    pwMsg.value = { ok: true, text: m.value.settings.passwordChanged }
  } catch (e: any) {
    pwMsg.value = { ok: false, text: serverText(e?.data?.statusMessage) || e?.message }
  } finally {
    busy.value = ''
  }
}

async function logoutAll() {
  await push.disable().catch(() => undefined)
  await api('/api/auth/logout-all', { method: 'POST' }).catch(() => undefined)
  setToken(null)
  await navigateTo('/login')
}

const exportError = ref('')
/** The export needs the login token, so it comes in through fetch and is handed to the browser as a file. */
async function downloadData() {
  busy.value = 'export'
  exportError.value = ''
  try {
    const blob = await api<Blob>('/api/account/export', { responseType: 'blob' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `wattswise-export-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000)
  } catch (e: any) {
    exportError.value = serverText(e?.data?.statusMessage) || m.value.settings.noAnswer
  } finally {
    busy.value = ''
  }
}

const del = reactive({ password: '', error: '' })
async function deleteAccount() {
  if (!confirm(isOwner.value ? m.value.settings.deleteConfirmOwner : m.value.settings.deleteConfirmMember)) return
  busy.value = 'delete'
  del.error = ''
  try {
    await push.disable().catch(() => undefined)
    await api('/api/account', { method: 'DELETE', body: { password: del.password } })
    setToken(null)
    await navigateTo('/login')
  } catch (e: any) {
    del.error = serverText(e?.data?.statusMessage) || e?.message
  } finally {
    busy.value = ''
  }
}

const logout = useLogout()

const loadError = ref<any>(null)
async function safeLoad() {
  try {
    await load()
    loadError.value = null
  } catch (e) {
    loadError.value = e
  }
}
async function retryLoad() {
  busy.value = 'load'
  await safeLoad()
  busy.value = ''
}

onMounted(async () => {
  // Back from SolarEdge Connect: /settings/connections?solaredge=ok or ?solaredge=<error>
  const route = useRoute()
  const se = route.query.solaredge
  if (typeof se === 'string') {
    results.solaredge = seResult(se)
    navigateTo({ query: {} }, { replace: true })
  }
  // Back from signing in with Hue: /settings/connections?hue=ok or ?hue=<error>
  if (typeof route.query.hue === 'string') {
    results.hue = seResult(route.query.hue)
    navigateTo({ query: {} }, { replace: true })
  }
  // And from Sonos: ?sonos=ok or ?sonos=<error>
  if (typeof route.query.sonos === 'string') {
    results.sonos = seResult(route.query.sonos)
    navigateTo({ query: {} }, { replace: true })
  }
  // And from Google: ?nest=ok or ?nest=<error>
  if (typeof route.query.nest === 'string') {
    results.nest = seResult(route.query.nest)
    navigateTo({ query: {} }, { replace: true })
  }
  push.init().catch(() => (push.state.value = 'unsupported'))
  await safeLoad()
  // A link to one group (the Security tab goes to /settings/sonos#doorbell): it only exists once loaded, so scroll to it now
  if (/^#[a-z]+$/.test(route.hash)) nextTick(() => document.getElementById(route.hash.slice(1))?.scrollIntoView({ block: 'start' }))
  // Sign-in may finish in another window or on another device: refresh when the page is shown again
  document.addEventListener('visibilitychange', onVisible)
})
onBeforeUnmount(() => document.removeEventListener('visibilitychange', onVisible))

function onVisible() {
  if (document.visibilityState === 'visible' && !busy.value) safeLoad()
}
</script>

<style scoped>
.guide-link { white-space: nowrap; color: var(--sys-blue); }
.row-btn { width: 100%; background: none; border-radius: 0; text-align: left; font: inherit; color: var(--text); }
.row-btn:active { transform: none; background: var(--fill-2); }
.lang-tile { font-size: 12px; font-weight: 700; letter-spacing: 0.02em; color: var(--text); }
.check { width: 20px; height: 20px; color: var(--text); stroke-width: 2.4; flex: none; }
.conn > summary { list-style: none; cursor: pointer; }
.conn > summary::-webkit-details-marker { display: none; }
.conn + .conn > summary::before { content: ''; position: absolute; top: 0; left: 56px; right: 0; height: 1px; background: var(--rule); }
.chev { width: 16px; height: 16px; color: var(--muted); transition: transform 0.3s var(--spring); }
.conn[open] .chev { transform: rotate(90deg); }
.conn .lead { flex: 1; }
.conn .title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.conn .detail { white-space: nowrap; flex: none; }
.conn-body { padding: 4px 16px 16px; }
.conn-body p { margin: 0 0 12px; }
.unit-in { display: inline-flex; align-items: center; justify-content: flex-end; gap: 4px; color: var(--text-2); width: 55%; }
.unit-in input { width: 100%; }
/* A row with help text gives the words the room and keeps the value narrow */
.stack-text + .unit-in, .stack-text + input { width: auto; flex: none; }
.stack-text + .unit-in input { width: 7ch; }
.list-row > .stack-text { flex: 1 1 auto; }
.row-btn:disabled { opacity: 0.6; }
.danger-text { color: var(--alert); }
.auto { display: inline-flex; align-items: center; gap: 6px; margin-top: 4px; color: var(--text-2); }
.auto input { width: 16px; height: 16px; margin: 0; }
.unit-in input:disabled { opacity: 0.6; }
.admin-link { color: var(--text); text-decoration: none; }
.danger-fill { background: var(--alert); border-color: var(--alert); color: #fff; }
.copy { user-select: all; word-break: break-all; }
.doorbell { display: flex; flex-direction: column; gap: 4px; background: var(--surface); border-radius: var(--radius); padding: 14px 16px 16px; }
.doorbell .field-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
.doorbell .range { width: 100%; }
.doorbell p { margin: 4px 0 0; }
.doorbell .field { margin-bottom: 12px; }
.doorbell .field-label { display: block; font-size: 14px; color: var(--text-2); margin: 0 2px 6px; }
/* iOS gives a time input a wide native minimum: keep it compact, on the right like the switches */
.doorbell .time { width: auto; min-width: 0; max-width: 140px; flex: none; text-align: center; padding: 8px 12px; -webkit-appearance: none; appearance: none; }
.field-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; }
.field-head .field-label { margin-bottom: 6px; }
.field-head button { font-size: 13px; padding: 0 2px; }
.days { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 4px; }
.day { padding: 8px 0; font-size: 14px; font-weight: 500; color: var(--text-2); min-width: 0; }
.day.on { background: var(--text); border-color: var(--text); color: var(--bg); font-weight: 600; }
.day.on:hover { background: var(--text); }
.speakers { border: 1px solid var(--rule); border-radius: var(--radius-sm); }
.speaker { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 48px; padding: 8px 12px; cursor: pointer; }
.speaker + .speaker { border-top: 1px solid var(--rule); }
.sounds { display: flex; flex-direction: column; gap: 2px; margin: 0 0 6px; }
.sound-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.sound-row .plain { padding: 4px 0; }
.upload { position: relative; display: inline-flex; align-self: flex-start; padding: 8px 14px; border: 1px solid var(--rule); border-radius: 999px; cursor: pointer; }
.upload input { position: absolute; inset: 0; opacity: 0; cursor: pointer; }
.foot { font-size: 13px; color: var(--text-2); margin: -4px 2px 0; max-width: 60ch; }
.wide { width: 100%; margin-top: 4px; padding: 13px; }
.stack-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; padding-right: 12px; }
.list-row input.range { -webkit-appearance: none; appearance: none; height: 4px; padding: 0; border-radius: 2px; margin: 10px 0 6px; background: linear-gradient(90deg, var(--text) calc(var(--p) * 100%), var(--fill) 0); }
.range::-webkit-slider-thumb { -webkit-appearance: none; width: 22px; height: 22px; border-radius: 50%; background: var(--surface); border: 2px solid var(--text); }
.range::-moz-range-thumb { width: 18px; height: 18px; border: 2px solid var(--text); border-radius: 50%; background: var(--surface); }
.range:focus-visible::-webkit-slider-thumb { outline: 2px solid var(--text); outline-offset: 2px; }
.list-row input.range:focus { box-shadow: none; }

/* Groups are spaced by a gap, not their margins */
.groups { display: flex; flex-direction: column; gap: 28px; max-width: 640px; }
.group > .section-title:first-child { margin-top: 0; }
.group > :last-child { margin-bottom: 0; }
.tuya-qr .qr { width: 200px; max-width: 100%; margin-top: 8px; background: #fff; border-radius: 12px; padding: 6px; }
.tuya-qr .qr :deep(svg) { display: block; width: 100%; height: auto; }
</style>
