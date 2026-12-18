/**
 * 天气查询技能
 *
 * 从 web-search.ts 提取，使用 Open-Meteo API 查询实时天气和空气质量。
 */

import { logger } from "../logger.js";
import { usAqiText } from "../utils/air-quality.js";
import { fetchWithTimeout } from "./http-utils.js";

// ── 类型 ─────────────────────────────────────────────────────

interface OpenMeteoGeocodingResult {
  id?: number;
  name?: string;
  latitude?: number;
  longitude?: number;
  country?: string;
  admin1?: string;
  timezone?: string;
}

interface OpenMeteoGeocodingResponse {
  results?: OpenMeteoGeocodingResult[];
}

interface OpenMeteoForecastResponse {
  timezone?: string;
  current?: {
    time?: string;
    temperature_2m?: number;
    apparent_temperature?: number;
    precipitation?: number;
    rain?: number;
    weather_code?: number;
    wind_speed_10m?: number;
    wind_direction_10m?: number;
  };
  daily?: {
    time?: string[];
    weather_code?: number[];
    temperature_2m_max?: number[];
    temperature_2m_min?: number[];
    precipitation_probability_max?: number[];
    precipitation_sum?: number[];
    wind_speed_10m_max?: number[];
  };
}

interface OpenMeteoAirQualityResponse {
  current?: {
    time?: string;
    us_aqi?: number;
    pm2_5?: number;
    pm10?: number;
  };
}

// ── 天气查询结果类型 ──────────────────────────────────────────

export interface WeatherResult {
  title: string;
  url: string;
  snippet: string;
  content: string;
  sourceType: "official";
  score: number;
  metadata: Record<string, unknown>;
}

// ── 辅助函数 ─────────────────────────────────────────────────

function weatherCodeText(code?: number): string {
  if (code === undefined) return "未知";
  if (code === 0) return "晴";
  if ([1, 2, 3].includes(code)) return "多云";
  if ([45, 48].includes(code)) return "雾";
  if ([51, 53, 55, 56, 57].includes(code)) return "毛毛雨";
  if ([61, 63, 65, 66, 67].includes(code)) return "雨";
  if ([71, 73, 75, 77].includes(code)) return "雪";
  if ([80, 81, 82].includes(code)) return "阵雨";
  if ([85, 86].includes(code)) return "阵雪";
  if ([95, 96, 99].includes(code)) return "雷暴";
  return `天气代码 ${code}`;
}

/**
 * 从查询词里抽地点，按“可信度从高到低”给出候选。
 * 用户口语常带前缀（“那武汉”“那么武汉”“然后武汉”），直接拿去地理编码会查不到；
 * 但“那曲”这类地名本身以“那”开头，所以保留原词优先，清洗后的写法作为候选兜底。
 */
export function extractWeatherLocations(queries: string[]): string[] {
  const first = queries[0] ?? "";
  const base = first
    .replace(/\d{4}-\d{2}-\d{2}/g, " ")
    .replace(/今天|今日|明天|明日|后天|后日|现在|实时|天气预报|天气|气温|温度|空气质量/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  // 问句尾缀（“咋样”“怎么样”“冷不冷”）不是地名，先剥掉再判断
  const stripQualifier = (text: string) =>
    text
      .replace(
        /(?:咋样|怎么样|怎样|如何|好吗|好嘛|冷不冷|热不热|下不下雨|会不会下雨|会下雨吗|带伞吗|多少度|几度)\s*$/,
        " "
      )
      .replace(/\s+/g, " ")
      .trim();

  const stripParticles = (text: string) =>
    stripQualifier(text).replace(/[的呀啊呢吧呗嘛啦哦哟哈]+$/g, "").trim();

  // 纯疑问/指示词，不可能是地点
  const NON_LOCATION_WORDS = new Set([
    "怎么样", "咋样", "怎样", "如何", "好吗", "好嘛", "冷不冷", "热不热",
    "下不下雨", "会不会下雨", "多少", "什么", "哪里", "哪儿", "这边", "那边",
    "这个", "那个", "哪个", "一下",
  ]);

  const variants = [
    base,
    base.replace(/^(?:那么|然后|所以|还有|就是|要不|请问|麻烦你|麻烦|帮我|查一下|查下|看看)/, "").trim(),
    // 只去掉一个“那/这”前缀，且后面至少还剩两个字
    base.replace(/^[那这](?=[\u4e00-\u9fa5]{2,})/, "").trim(),
  ];

  const candidates: string[] = [];
  for (const variant of variants) {
    const cleaned = stripParticles(variant);
    if (cleaned.length >= 2 && !NON_LOCATION_WORDS.has(cleaned) && !candidates.includes(cleaned)) {
      candidates.push(cleaned);
    }
  }
  return candidates;
}

function weatherForecastIndex(queries: string[]): number {
  const queryText = queries.join(" ");
  if (/后天|后日/.test(queryText)) return 2;
  if (/明天|明日/.test(queryText)) return 1;
  return 0;
}

// ── 主查询函数 ───────────────────────────────────────────────

export async function searchWeather(
  queries: string[],
  signal?: AbortSignal
): Promise<WeatherResult[]> {
  const locations = extractWeatherLocations(queries);
  if (locations.length === 0) {
    logger.warn("weather", "missing location", { queries });
    return [];
  }

  // 地理编码：按候选顺序尝试，命中即停；第一个写法成功时不额外发请求
  let place: OpenMeteoGeocodingResult | undefined;
  let matchedLocation = "";
  for (const location of locations.slice(0, 3)) {
    const geocodingURL = new URL("https://geocoding-api.open-meteo.com/v1/search");
    geocodingURL.searchParams.set("name", location);
    geocodingURL.searchParams.set("count", "5");
    geocodingURL.searchParams.set("language", "zh");
    geocodingURL.searchParams.set("format", "json");

    const geocodingResponse = await fetchWithTimeout(geocodingURL, 12000, { signal });
    if (!geocodingResponse.ok) {
      throw new Error(`天气地点查询失败: HTTP ${geocodingResponse.status}`);
    }

    const geocoding = (await geocodingResponse.json()) as OpenMeteoGeocodingResponse;
    const candidates = geocoding.results ?? [];
    const found =
      candidates.find((item) => item.name === location && item.country === "中国") ??
      candidates.find((item) => item.country === "中国") ??
      candidates[0];

    if (found?.name && found.latitude !== undefined && found.longitude !== undefined) {
      place = found;
      matchedLocation = location;
      break;
    }
    logger.warn("weather", "location candidate not found", { location });
  }

  if (!place?.name || place.latitude === undefined || place.longitude === undefined) {
    logger.warn("weather", "location not found", { locations });
    return [];
  }
  if (matchedLocation !== locations[0]) {
    logger.info("weather", "location normalized", {
      requested: locations[0],
      matched: matchedLocation,
      resolved: place.name,
    });
  }

  // 天气预报
  const forecastURL = new URL("https://api.open-meteo.com/v1/forecast");
  forecastURL.searchParams.set("latitude", String(place.latitude));
  forecastURL.searchParams.set("longitude", String(place.longitude));
  forecastURL.searchParams.set("timezone", "auto");
  forecastURL.searchParams.set("forecast_days", "3");
  forecastURL.searchParams.set(
    "current",
    "temperature_2m,apparent_temperature,precipitation,rain,weather_code,wind_speed_10m,wind_direction_10m"
  );
  forecastURL.searchParams.set(
    "daily",
    "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,wind_speed_10m_max"
  );

  const forecastResponse = await fetchWithTimeout(forecastURL, 12000, {
    signal,
    headers: { Accept: "application/json" },
  });
  if (!forecastResponse.ok) {
    throw new Error(`天气预报查询失败: HTTP ${forecastResponse.status}`);
  }

  const forecast = (await forecastResponse.json()) as OpenMeteoForecastResponse;
  const current = forecast.current;
  const daily = forecast.daily;

  // 空气质量（可选）
  let airQuality: OpenMeteoAirQualityResponse["current"];
  if (/空气质量|aqi|pm\s*2[._]?5|pm10/i.test(queries.join(" "))) {
    try {
      const airQualityURL = new URL("https://air-quality-api.open-meteo.com/v1/air-quality");
      airQualityURL.searchParams.set("latitude", String(place.latitude));
      airQualityURL.searchParams.set("longitude", String(place.longitude));
      airQualityURL.searchParams.set("timezone", "auto");
      airQualityURL.searchParams.set("current", "us_aqi,pm2_5,pm10");
      const airQualityResponse = await fetchWithTimeout(airQualityURL, 12000, {
        signal,
        headers: { Accept: "application/json" },
      });
      if (airQualityResponse.ok) {
        airQuality = ((await airQualityResponse.json()) as OpenMeteoAirQualityResponse).current;
      } else {
        logger.warn("weather", "air quality query failed", {
          status: airQualityResponse.status,
          location,
        });
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      logger.warn("weather", "air quality query failed", {
        location,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const forecastIndex = weatherForecastIndex(queries);
  const forecastLabel = ["今日", "明日", "后日"][forecastIndex];
  const forecastDate = daily?.time?.[forecastIndex] ?? "未知日期";
  const displayName = [place.name, place.admin1, place.country]
    .filter(Boolean)
    .filter((value, index, values) => values.indexOf(value) === index)
    .join("，");

  const summary = [
    `地点：${displayName}`,
    `观测时间：${current?.time ?? "未知"}（${forecast.timezone ?? place.timezone ?? "当地时区"}）`,
    forecastIndex === 0
      ? `当前：${weatherCodeText(current?.weather_code)}，${current?.temperature_2m ?? "未知"}°C，体感 ${current?.apparent_temperature ?? "未知"}°C，降水 ${current?.precipitation ?? 0} mm，风速 ${current?.wind_speed_10m ?? "未知"} km/h`
      : "",
    `${forecastLabel}（${forecastDate}）：${weatherCodeText(daily?.weather_code?.[forecastIndex])}，${daily?.temperature_2m_min?.[forecastIndex] ?? "未知"}~${daily?.temperature_2m_max?.[forecastIndex] ?? "未知"}°C`,
    `${forecastLabel}最高降水概率：${daily?.precipitation_probability_max?.[forecastIndex] ?? "未知"}%`,
    `${forecastLabel}预计降水量：${daily?.precipitation_sum?.[forecastIndex] ?? "未知"} mm，最大风速 ${daily?.wind_speed_10m_max?.[forecastIndex] ?? "未知"} km/h`,
    airQuality
      ? `空气质量（${airQuality.time ?? "当前"}）：美标 AQI ${airQuality.us_aqi ?? "未知"}（${usAqiText(airQuality.us_aqi)}），PM2.5 ${airQuality.pm2_5 ?? "未知"} μg/m³，PM10 ${airQuality.pm10 ?? "未知"} μg/m³`
      : "",
  ].filter(Boolean).join("；");

  logger.info("weather", "forecast completed", {
    requestedLocation: locations[0],
    matchedLocation,
    resolvedLocation: displayName,
    latitude: place.latitude,
    longitude: place.longitude,
    observationTime: current?.time,
  });

  return [
    {
      title:
        forecastIndex === 0
          ? `${place.name}实时天气与今日预报`
          : `${place.name}${forecastLabel}天气预报`,
      url: forecastURL.toString(),
      snippet: summary,
      content: summary,
      sourceType: "official" as const,
      score: 100,
      metadata: {
        location: `${place.name}${place.admin1 ? `，${place.admin1}` : ""}${place.country ? `，${place.country}` : ""}`,
        latitude: place.latitude,
        longitude: place.longitude,
        timezone: forecast.timezone,
        observationTime: current?.time,
        forecastDate,
        forecastDayOffset: forecastIndex,
        usAqi: airQuality?.us_aqi,
        pm25: airQuality?.pm2_5,
        pm10: airQuality?.pm10,
        temperatureC: current?.temperature_2m,
        apparentTemperatureC: current?.apparent_temperature,
        precipitationMm: current?.precipitation,
        rainMm: current?.rain,
        windSpeedKmh: current?.wind_speed_10m,
        windDirection: current?.wind_direction_10m,
        weatherCode: current?.weather_code,
        minTemperatureC: daily?.temperature_2m_min?.[forecastIndex],
        maxTemperatureC: daily?.temperature_2m_max?.[forecastIndex],
        precipitationProbability:
          daily?.precipitation_probability_max?.[forecastIndex],
        precipitationSumMm: daily?.precipitation_sum?.[forecastIndex],
      },
    },
  ];
}
