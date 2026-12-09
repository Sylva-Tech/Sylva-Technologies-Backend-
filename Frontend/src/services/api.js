import axios from 'axios';

// Production backend API
const apiBaseUrl =
  import.meta.env.VITE_API_BASE_URL ||
  'https://sylva-technologies-backend.onrender.com/api';

const api = axios.create({
  baseURL: apiBaseUrl,
  withCredentials: true,
  headers: {
    'Content-Type': 'application/json',
  },
});

// Attach token if present
api.interceptors.request.use((config) => {
  try {
    const token = localStorage.getItem('sylva-token');

    if (token) {
      config.headers = config.headers || {};
      config.headers.Authorization = `Bearer ${token}`;
    }
  } catch (err) {
    // Ignore localStorage errors
  }

  return config;
});

const SESSION_CODES = new Set([
  'SESSION_EXPIRED',
  'TOKEN_INVALID',
  'TOKEN_NOT_ACTIVE',
  'TOKEN_MISSING',
  'AUTHENTICATION_REQUIRED',
  'ACCOUNT_INACTIVE',
]);

let sessionRedirectScheduled = false;

api.interceptors.response.use(
  (response) => response,
  (error) => {
    const status = error?.response?.status;
    const code = error?.response?.data?.code;

    if (status === 401 && SESSION_CODES.has(code)) {
      try {
        localStorage.removeItem('sylva-token');

        if (typeof window !== 'undefined' && !sessionRedirectScheduled) {
          sessionRedirectScheduled = true;
          window.dispatchEvent(
            new CustomEvent('sylva:session-expired', {
              detail: {
                code,
                message:
                  error?.response?.data?.message ||
                  'Session expired. Please sign in again.',
              },
            })
          );

          const isAdminPath = window.location.pathname.startsWith('/admin');
          const destination = isAdminPath ? '/admin/login' : '/login';
          const alreadyAtDestination = window.location.pathname === destination;

          if (!alreadyAtDestination) {
            window.location.assign(destination);
          }
        }
      } catch (storageError) {
        // A blocked storage implementation must not prevent the request rejection.
      }
    }

    return Promise.reject(error);
  }
);

// =====================================================
// PRODUCTS
// =====================================================

export const fetchProducts = async (params = {}) => {
  const response = await api.get('/products', { params });
  return response.data;
};

// Product by slug
export const fetchProductBySlug = async (slug) => {
  const response = await api.get(`/products/slug/${slug}`);
  return response.data;
};

export const submitProductReview = async (productId, reviewData) => {
  const response = await api.post(
    `/products/${productId}/reviews`,
    reviewData
  );
  return response.data;
};

// =====================================================
// CATEGORIES
// =====================================================

export const fetchCategories = async () => {
  const response = await api.get('/categories');
  return response.data;
};

// =====================================================
// ADVERTISEMENTS
// =====================================================

export const fetchAdvertisements = async () => {
  const response = await api.get('/advertisements');
  return response.data;
};

export const fetchFlipAdvertisements = async () => {
  const response = await api.get('/flip-advertisements');
  return response.data;
};

// =====================================================
// HEALTH CHECK
// =====================================================

export const healthCheck = async () => {
  const response = await api.get('/health');
  return response.data;
};

// =====================================================
// ADMIN SELLERS
// =====================================================

export const getAdminSellers = async () => {
  const response = await api.get(
    '/seller-management/admin/sellers'
  );

  return response.data;
};

export const getAdminSeller = async (sellerId) => {
  const response = await api.get(
    `/seller-management/admin/sellers/${sellerId}`
  );

  return response.data;
};

export const updateSellerStoreName = async (
  sellerId,
  storeName
) => {
  const response = await api.patch(
    `/seller-management/admin/sellers/${sellerId}/store`,
    {
      storeName,
    }
  );

  return response.data;
};

export const suspendSeller = async (
  sellerId,
  reason
) => {
  const response = await api.patch(
    `/seller-management/admin/sellers/${sellerId}/suspend`,
    {
      reason,
    }
  );

  return response.data;
};

export const banSeller = async (
  sellerId,
  reason
) => {
  const response = await api.patch(
    `/seller-management/admin/sellers/${sellerId}/ban`,
    {
      reason,
    }
  );

  return response.data;
};

export const reactivateSeller = async (
  sellerId
) => {
  const response = await api.patch(
    `/seller-management/admin/sellers/${sellerId}/reactivate`
  );

  return response.data;
};

// =====================================================
// SELLER STATUS
// =====================================================

export const getSellerStatus = async () => {
  const response = await api.get(
    '/seller-management/seller/status'
  );

  return response.data;
};

// =====================================================
// SELLER APPEALS
// =====================================================

export const submitSellerAppeal = async (
  type,
  reason
) => {
  const response = await api.post(
    '/seller-management/seller/appeals',
    {
      type,
      reason,
    }
  );

  return response.data;
};

export const getSellerAppeals = async () => {
  const response = await api.get(
    '/seller-management/seller/appeals'
  );

  return response.data;
};

// =====================================================
// ADMIN SELLER APPEALS
// =====================================================

export const getAdminAppeals = async () => {
  const response = await api.get(
    '/seller-management/admin/appeals'
  );

  return response.data;
};

export const approveSellerAppeal = async (
  appealId,
  responseText = ''
) => {
  const response = await api.patch(
    `/seller-management/admin/appeals/${appealId}/approve`,
    {
      response: responseText,
    }
  );

  return response.data;
};

export const rejectSellerAppeal = async (
  appealId,
  responseText
) => {
  const response = await api.patch(
    `/seller-management/admin/appeals/${appealId}/reject`,
    {
      response: responseText,
    }
  );

  return response.data;
};

// =====================================================
// GOOGLE SHEET PRODUCT SYNC
// =====================================================

export const syncGoogleSheetProducts = async () => {
  const response = await api.post(
    '/admin/products/sync-google-sheet'
  );

  return response.data;
};

// =====================================================
// DEFAULT API EXPORT
// =====================================================

export default api;